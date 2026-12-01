"use strict";

let books = [];
let requests = [];
let wantedRequests = [];
let notifications = [];
let profile = null;
let stats = { books: 0, requests: 0, members: 0, completed: 0, recent: [], popular: [] };
let activeFilter = "All";
let catalogResults = [];
let catalogPage = 1;
let catalogTotal = 0;
let searchTimer = null;
let searchGeneration = 0;
let authMode = "login";

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body) headers["Content-Type"] = "application/json";
  const response = await fetch(path, { ...options, headers, credentials: "same-origin" });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || "The request could not be completed.");
  return result;
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

function showToast(message) {
  const toast = document.getElementById("toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 3500);
}

function goTo(id) {
  document.getElementById(id).scrollIntoView({ behavior: "smooth" });
  document.getElementById("navLinks").classList.remove("open");
  document.getElementById("menuBtn").setAttribute("aria-expanded", "false");
}

document.getElementById("menuBtn").addEventListener("click", () => {
  const nav = document.getElementById("navLinks");
  const opened = nav.classList.toggle("open");
  document.getElementById("menuBtn").setAttribute("aria-expanded", String(opened));
});
document.querySelectorAll("#navLinks a").forEach(link => link.addEventListener("click", () => {
  document.getElementById("navLinks").classList.remove("open");
  document.getElementById("menuBtn").setAttribute("aria-expanded", "false");
}));

function setFilter(status, button) {
  activeFilter = status;
  document.querySelectorAll(".filter").forEach(item => item.classList.toggle("active", item === button));
  renderBooks();
}

function clearFilters() {
  document.getElementById("search").value = "";
  document.getElementById("category").value = "All";
  document.getElementById("sort").value = "recent";
  activeFilter = "All";
  catalogResults = [];
  catalogTotal = 0;
  catalogPage = 1;
  document.querySelectorAll(".filter").forEach(item => item.classList.toggle("active", item.dataset.filter === "All"));
  renderBooks();
}

function queueCatalogSearch() {
  const query = document.getElementById("search").value.trim();
  clearTimeout(searchTimer);
  catalogResults = [];
  catalogTotal = 0;
  catalogPage = 1;
  renderBooks();
  if (query.length < 2) return;
  const generation = ++searchGeneration;
  document.getElementById("resultCount").textContent = "Searching the public catalog…";
  searchTimer = setTimeout(() => loadCatalog(query, 1, generation), 350);
}

async function loadCatalog(query, page, generation = ++searchGeneration) {
  const container = document.getElementById("books");
  container.innerHTML = `<div class="loading">Searching books…</div>`;
  try {
    const result = await api(`/api/catalog?q=${encodeURIComponent(query)}&page=${page}`);
    if (generation !== searchGeneration || query !== document.getElementById("search").value.trim()) return;
    catalogResults = result.results;
    catalogTotal = result.total;
    catalogPage = result.page;
    renderBooks();
  } catch (error) {
    if (generation !== searchGeneration) return;
    catalogResults = [];
    catalogTotal = 0;
    renderBooks();
    document.getElementById("resultCount").textContent = error.message;
  }
}

function changeCatalogPage(page) {
  const query = document.getElementById("search").value.trim();
  if (query.length >= 2 && page >= 1) loadCatalog(query, page);
}

function coverMarkup(book) {
  const url = book.coverUrl || (book.coverId ? `https://covers.openlibrary.org/b/id/${Number(book.coverId)}-M.jpg` : "");
  return url
    ? `<img src="${escapeHTML(url)}" alt="Cover of ${escapeHTML(book.title)}" loading="lazy" onerror="this.remove()">`
    : escapeHTML(book.icon || "📘");
}

function bookCard(book) {
  const hasCopy = book.ownerId !== null && book.ownerId !== undefined;
  const isMine = Boolean(book.mine);
  const availability = book.availability || "Available";
  const requested = requests.some(item => item.mine && Number(item.bookId) === Number(book.id));
  const statusText = !hasCopy ? (book.year ? `Catalog · ${book.year}` : "No community copy")
    : availability === "Unavailable" ? "Currently unavailable"
      : book.status === "Exchange" ? "For exchange" : "Available to borrow";
  const availabilityBadge = hasCopy
    ? `<span class="availability ${availability === "Unavailable" ? "unavailable" : ""}">${availability === "Available" ? "● Available" : "● Unavailable"}</span>`
    : "";
  let action;
  if (!hasCopy) {
    action = `<div class="book-actions"><button class="btn soft small" data-action="wanted" data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">Request this book</button><button class="btn outline small" data-action="list-copy" data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">List a copy</button></div>`;
  } else if (isMine) {
    action = `<div class="book-actions"><button class="btn soft small" onclick="editBook(${Number(book.id)})">Edit</button><button class="btn outline small" onclick="deleteBook(${Number(book.id)})">Delete</button></div>`;
  } else if (availability !== "Available") {
    action = `<button class="btn soft" data-action="wanted" data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">Request when available</button>`;
  } else if (requested) {
    action = `<button class="btn soft" disabled>Request sent</button>`;
  } else {
    action = `<button class="btn primary" onclick="requestBook(${Number(book.id)})">Request this copy</button>`;
  }
  const details = hasCopy ? `onclick="openBookDetails(${Number(book.id)})"` : "";
  return `<article class="book"><button class="book-details" ${details} ${hasCopy ? 'aria-label="View details for ' + escapeHTML(book.title) + '"' : "disabled"}><div class="cover ${escapeHTML(book.tone || "green")}">${coverMarkup(book)}</div><h3>${escapeHTML(book.title)}</h3></button><div class="author">by ${escapeHTML(book.author)}${book.year ? ` · ${escapeHTML(book.year)}` : ""}</div><div class="book-meta"><span class="tag">${escapeHTML(book.category || "Catalog")}</span><span class="status">${escapeHTML(statusText)}</span></div>${availabilityBadge}${action}</article>`;
}

function renderBooks() {
  const query = document.getElementById("search").value.toLowerCase().trim();
  const category = document.getElementById("category").value;
  const sort = document.getElementById("sort").value;
  const matchesQuery = book => book.title.toLowerCase().includes(query) || book.author.toLowerCase().includes(query);
  const communityMatches = books.filter(book => matchesQuery(book));
  let visibleBooks;

  if (query.length >= 2 && catalogResults.length) {
    visibleBooks = catalogResults.map(record => {
      const match = communityMatches.find(book => book.title.toLowerCase() === record.title.toLowerCase());
      return match ? { ...match, year: record.year, coverId: record.coverId } : record;
    });
    const shownIds = new Set(visibleBooks.filter(book => book.ownerId !== undefined).map(book => book.id));
    visibleBooks.push(...communityMatches.filter(book => !shownIds.has(book.id)));
  } else {
    visibleBooks = communityMatches;
  }

  if (category !== "All") visibleBooks = visibleBooks.filter(book => book.category === category);
  if (activeFilter === "Exchange") visibleBooks = visibleBooks.filter(book => book.status === "Exchange");
  else if (activeFilter === "Available") visibleBooks = visibleBooks.filter(book => book.ownerId !== undefined && book.availability === "Available");
  else if (activeFilter === "Unavailable") visibleBooks = visibleBooks.filter(book => book.ownerId !== undefined && book.availability === "Unavailable");
  if (sort === "title") visibleBooks.sort((a, b) => a.title.localeCompare(b.title));
  if (sort === "author") visibleBooks.sort((a, b) => a.author.localeCompare(b.author));
  if (sort === "recent") visibleBooks.sort((a, b) => Number(b.id) - Number(a.id));
  if (sort === "popular") visibleBooks.sort((a, b) => Number(b.requestCount || 0) - Number(a.requestCount || 0));

  document.getElementById("resultCount").textContent = query.length >= 2 && catalogResults.length
    ? `${catalogTotal.toLocaleString()} catalog records · page ${catalogPage}`
    : `${visibleBooks.length} ${visibleBooks.length === 1 ? "book" : "books"} shown`;
  const container = document.getElementById("books");
  container.innerHTML = visibleBooks.length
    ? visibleBooks.map(bookCard).join("")
    : `<div class="empty"><div style="font-size:35px">🔎</div><strong>No books to show</strong><p>${query.length >= 2 ? "No matching books found. Try another title or author." : "No listings match these filters."}</p><button class="btn soft small" onclick="clearFilters()">Clear filters</button></div>`;

  const pageCount = Math.max(1, Math.ceil(catalogTotal / 24));
  document.getElementById("catalogPagination").hidden = !(query.length >= 2 && catalogTotal > 0);
  document.getElementById("previousPage").disabled = catalogPage <= 1;
  document.getElementById("nextPage").disabled = catalogPage >= pageCount;
  document.getElementById("pageLabel").textContent = `Page ${catalogPage.toLocaleString()} of ${pageCount.toLocaleString()}`;
  renderDashboard();
}

function renderHome() {
  const featured = (items, id, empty) => {
    const container = document.getElementById(id);
    const visibleItems = items.map(book => ({ ...book, mine: Boolean(profile && Number(book.ownerId) === Number(profile.id)) }));
    container.innerHTML = items.length ? visibleItems.map(bookCard).join("")
      : `<div class="empty">${escapeHTML(empty)}</div>`;
  };
  featured(stats.recent || [], "recentBooks", "No community listings yet. Be the first to share a book.");
  featured(stats.popular || [], "popularBooks", "Popular books will appear as members request listings.");
  renderStats();
}

function renderStats() {
  document.getElementById("totalBooks").textContent = Number(stats.books || 0).toLocaleString();
  document.getElementById("totalRequests").textContent = Number(stats.requests || 0).toLocaleString();
  document.getElementById("totalMembers").textContent = Number(stats.members || 0).toLocaleString();
  document.getElementById("totalCompleted").textContent = Number(stats.completed || 0).toLocaleString();
}

function openBookDetails(id) {
  const book = books.find(item => Number(item.id) === Number(id));
  if (!book) return;
  const isAvailable = book.availability === "Available";
  const ownerActions = book.mine
    ? `<div class="form-actions"><button class="btn primary" onclick="closeBookDetails();editBook(${Number(book.id)})">Edit listing</button><button class="btn outline" onclick="closeBookDetails();deleteBook(${Number(book.id)})">Delete listing</button></div>`
    : isAvailable
      ? `<button class="btn primary" onclick="closeBookDetails();requestBook(${Number(book.id)})">Request this copy</button>`
      : `<button class="btn primary" data-action="wanted" data-close-details data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">Request when available</button>`;
  const image = book.coverUrl ? `<img class="details-cover" src="${escapeHTML(book.coverUrl)}" alt="Cover of ${escapeHTML(book.title)}">` : "";
  document.getElementById("bookDetails").innerHTML = `${image}<div class="kicker">Book details</div><h2 id="detailsTitle">${escapeHTML(book.title)}</h2><p class="sub">by ${escapeHTML(book.author)}</p><p><span class="tag">${escapeHTML(book.category)}</span> <span class="availability ${isAvailable ? "" : "unavailable"}">${isAvailable ? "Available" : "Unavailable"}</span></p><p>${escapeHTML(book.description || "No additional details provided.")}</p><p class="notice">Listed by ${escapeHTML(book.ownerName || "BookBridge member")} · ${new Date(book.createdAt).toLocaleDateString()}</p>${ownerActions}`;
  document.getElementById("detailsModal").classList.add("show");
}

function closeBookDetails() {
  document.getElementById("detailsModal").classList.remove("show");
}

async function editBook(id) {
  const book = books.find(item => Number(item.id) === Number(id));
  if (!book || !book.mine) return;
  document.getElementById("bookId").value = String(book.id);
  document.getElementById("title").value = book.title;
  document.getElementById("author").value = book.author;
  document.getElementById("description").value = book.description || "";
  document.getElementById("newCategory").value = book.category;
  document.getElementById("newStatus").value = book.status;
  document.getElementById("newAvailability").value = book.availability || "Available";
  document.getElementById("availabilityField").hidden = false;
  document.getElementById("bookSubmit").textContent = "Save changes";
  document.getElementById("bookCancelEdit").hidden = false;
  document.getElementById("removeCoverLabel").hidden = !book.coverUrl;
  document.getElementById("removeCover").checked = false;
  const preview = document.getElementById("coverPreview");
  preview.hidden = !book.coverUrl;
  preview.src = book.coverUrl || "";
  document.getElementById("coverUpload").value = "";
  goTo("addbook");
}

function resetBookForm() {
  const form = document.getElementById("bookForm");
  form.reset();
  document.getElementById("bookId").value = "";
  document.getElementById("availabilityField").hidden = true;
  document.getElementById("bookSubmit").textContent = "Add to library +";
  document.getElementById("bookCancelEdit").hidden = true;
  document.getElementById("removeCoverLabel").hidden = true;
  document.getElementById("coverPreview").hidden = true;
  document.getElementById("coverPreview").removeAttribute("src");
}

async function deleteBook(id) {
  const book = books.find(item => Number(item.id) === Number(id));
  if (!book || !book.mine) return;
  if (!confirm(`Delete your listing for "${book.title}"? Pending requests will also be removed.`)) return;
  try {
    await api(`/api/books/${id}`, { method: "DELETE" });
    await refreshData();
    showToast("Book listing deleted.");
  } catch (error) {
    showToast(error.message);
  }
}

function listCatalogBook(title, author) {
  resetBookForm();
  document.getElementById("title").value = title;
  document.getElementById("author").value = author;
  document.getElementById("newCategory").value = "Other";
  goTo("addbook");
  document.getElementById("newCategory").focus();
}

function requestWantedBook(title = "", author = "") {
  if (!profile) {
    showToast("Sign in to request a book.");
    openAuth();
    return;
  }
  document.getElementById("wantedTitle").value = title;
  document.getElementById("wantedAuthor").value = author;
  goTo("exchange");
  document.getElementById("wantedTitle").focus();
}

async function requestBook(id) {
  if (!profile) {
    showToast("Sign in before requesting a community copy.");
    openAuth();
    return;
  }
  try {
    await api("/api/requests", { method: "POST", body: JSON.stringify({ bookId: id }) });
    await refreshData();
    showToast("Request sent to the book owner.");
  } catch (error) {
    showToast(error.message);
    if (error.message.includes("Sign in")) openAuth();
  }
}

function renderRequests() {
  const container = document.getElementById("requests");
  if (!profile) {
    container.innerHTML = `<div class="empty"><strong>Sign in to manage exchanges</strong><p>Your sent and received requests will appear here.</p><button class="btn soft small" onclick="openAuth()">Sign in</button></div>`;
    return;
  }
  if (!requests.length) {
    container.innerHTML = `<div class="empty"><div style="font-size:35px">📭</div><strong>No exchanges yet</strong><p>Requests you send and receive will appear here.</p></div>`;
    return;
  }
  container.innerHTML = requests.map(request => {
    let action = "";
    if (request.mine && request.status === "Pending") action = `<button class="btn soft small" onclick="updateRequest(${Number(request.id)},'cancel')">Cancel</button>`;
    else if (!request.mine && request.status === "Pending") action = `<button class="btn primary small" onclick="updateRequest(${Number(request.id)},'Accepted')">Accept</button><button class="btn outline small" onclick="updateRequest(${Number(request.id)},'Declined')">Reject</button>`;
    else if (request.status === "Accepted") action = `<button class="btn soft small" onclick="updateRequest(${Number(request.id)},'Completed')">Mark complete</button>`;
    const otherPerson = request.mine ? `Requested from ${escapeHTML(request.ownerName || "community")}` : `Requested by ${escapeHTML(request.requesterName)}`;
    return `<div class="request"><div><strong>${escapeHTML(request.title)}</strong><small>${otherPerson} · ${new Date(request.createdAt).toLocaleDateString()}</small></div><div class="request-actions"><span class="badge ${request.status === "Accepted" ? "accepted" : ""}">${escapeHTML(request.status)}</span>${action}</div></div>`;
  }).join("");
}

async function updateRequest(id, status) {
  try {
    const endpoint = `/api/requests/${id}`;
    if (status === "cancel") await api(endpoint, { method: "DELETE" });
    else await api(endpoint, { method: "PATCH", body: JSON.stringify({ status }) });
    await refreshData();
    showToast(status === "cancel" ? "Request cancelled." : `Request marked ${status.toLowerCase()}.`);
  } catch (error) {
    showToast(error.message);
  }
}

function renderWantedRequests() {
  const container = document.getElementById("wantedRequests");
  if (!wantedRequests.length) {
    container.innerHTML = `<div class="empty">No open book requests. Post the first one.</div>`;
    return;
  }
  container.innerHTML = wantedRequests.map(item => `<div class="request"><div><strong>${escapeHTML(item.title)}</strong><small>${escapeHTML(item.author || "Any author")} · ${escapeHTML(item.category)} · requested by ${escapeHTML(item.requesterName)}${item.mine ? " (you)" : ""}</small>${item.notes ? `<small>${escapeHTML(item.notes)}</small>` : ""}</div>${item.mine ? `<button class="btn outline small" onclick="cancelWantedRequest(${Number(item.id)})">Cancel</button>` : ""}</div>`).join("");
}

async function cancelWantedRequest(id) {
  try {
    await api(`/api/book-requests/${id}`, { method: "DELETE" });
    await refreshData();
    showToast("Book request cancelled.");
  } catch (error) {
    showToast(error.message);
  }
}

function renderNotifications() {
  const unread = notifications.filter(item => !item.readAt).length;
  const count = document.getElementById("notificationCount");
  count.hidden = !unread;
  count.textContent = String(unread);
  const panel = document.getElementById("notificationPanel");
  if (!profile) {
    panel.innerHTML = `<div class="notification-item">Sign in to receive activity updates.</div>`;
  } else if (!notifications.length) {
    panel.innerHTML = `<div class="notification-item">You’re all caught up.</div>`;
  } else {
    panel.innerHTML = `<div class="form-actions" style="justify-content:space-between"><strong>Recent updates</strong><button class="btn outline small" onclick="markAllNotificationsRead()">Mark all read</button></div>${notifications.map(item => `<button class="notification-item ${item.readAt ? "" : "unread"}" style="width:100%;text-align:left;border:0" onclick="markNotificationRead(${Number(item.id)})">${escapeHTML(item.message)}<small>${new Date(item.createdAt).toLocaleString()}</small></button>`).join("")}`;
  }
}

function toggleNotifications() {
  const panel = document.getElementById("notificationPanel");
  const opened = panel.hidden;
  panel.hidden = !opened;
  document.getElementById("notificationBtn").setAttribute("aria-expanded", String(opened));
}

async function markNotificationRead(id) {
  try {
    await api(`/api/notifications/${id}`, { method: "PATCH" });
    notifications = notifications.map(item => item.id === id ? { ...item, readAt: new Date().toISOString() } : item);
    renderNotifications();
  } catch (error) {
    showToast(error.message);
  }
}

async function markAllNotificationsRead() {
  try {
    await api("/api/notifications/read-all", { method: "PATCH" });
    notifications = notifications.map(item => ({ ...item, readAt: item.readAt || new Date().toISOString() }));
    renderNotifications();
  } catch (error) {
    showToast(error.message);
  }
}

document.getElementById("bookForm").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitButton = document.getElementById("bookSubmit");
  if (!profile) {
    showToast("Sign in before listing a book.");
    openAuth();
    return;
  }
  const file = document.getElementById("coverUpload").files[0];
  if (file && file.size > 1_000_000) {
    showToast("Cover images must be smaller than 1 MB.");
    return;
  }
  submitButton.disabled = true;
  try {
    const coverDataUrl = file ? await readFileAsDataUrl(file) : "";
    const bookId = document.getElementById("bookId").value;
    const body = {
      title: document.getElementById("title").value.trim(),
      author: document.getElementById("author").value.trim(),
      description: document.getElementById("description").value.trim(),
      category: document.getElementById("newCategory").value,
      status: document.getElementById("newStatus").value,
      ...(bookId ? {
        availability: document.getElementById("newAvailability").value,
        removeCover: document.getElementById("removeCover").checked
      } : {})
    };
    if (coverDataUrl) body.coverDataUrl = coverDataUrl;
    await api(bookId ? `/api/books/${bookId}` : "/api/books", {
      method: bookId ? "PATCH" : "POST", body: JSON.stringify(body)
    });
    resetBookForm();
    await refreshData();
    showToast(bookId ? "Book listing updated." : "Book listed for the community.");
    goTo("library");
  } catch (error) {
    showToast(error.message);
  } finally {
    submitButton.disabled = false;
  }
});

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("Could not read the selected cover image."));
    reader.readAsDataURL(file);
  });
}

document.getElementById("coverUpload").addEventListener("change", async event => {
  const file = event.currentTarget.files[0];
  const preview = document.getElementById("coverPreview");
  if (!file) return;
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 1_000_000) {
    event.currentTarget.value = "";
    showToast("Choose a PNG, JPEG, or WebP image smaller than 1 MB.");
    return;
  }
  try {
    preview.src = await readFileAsDataUrl(file);
    preview.hidden = false;
    document.getElementById("removeCover").checked = false;
  } catch (error) {
    showToast(error.message);
  }
});

document.getElementById("removeCover").addEventListener("change", event => {
  if (event.currentTarget.checked) {
    document.getElementById("coverUpload").value = "";
    document.getElementById("coverPreview").hidden = true;
  }
});

document.getElementById("bookForm").addEventListener("reset", () => {
  setTimeout(() => {
    if (!document.getElementById("bookId").value) {
      document.getElementById("coverPreview").hidden = true;
      document.getElementById("coverPreview").removeAttribute("src");
    }
  }, 0);
});

document.getElementById("wantedForm").addEventListener("submit", async event => {
  event.preventDefault();
  if (!profile) {
    showToast("Sign in to post a book request.");
    openAuth();
    return;
  }
  const submitButton = event.currentTarget.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  try {
    await api("/api/book-requests", {
      method: "POST",
      body: JSON.stringify({
        title: document.getElementById("wantedTitle").value.trim(),
        author: document.getElementById("wantedAuthor").value.trim(),
        category: document.getElementById("wantedCategory").value,
        notes: document.getElementById("wantedNotes").value.trim()
      })
    });
    event.currentTarget.reset();
    await refreshData();
    showToast("Book request posted. We’ll notify you when it’s listed.");
  } catch (error) {
    showToast(error.message);
  } finally {
    submitButton.disabled = false;
  }
});

function renderDashboard() {
  const mine = books.filter(book => book.mine);
  document.getElementById("myBooks").textContent = String(mine.length);
  document.getElementById("myRequests").textContent = String(requests.filter(item => item.mine).length);
  document.getElementById("pendingRequests").textContent = String(requests.filter(item => item.status === "Pending").length);
  document.getElementById("completedRequests").textContent = String(requests.filter(item => item.status === "Completed").length);
  const listingContainer = document.getElementById("myListings");
  if (!profile) {
    listingContainer.innerHTML = `<div class="empty"><button class="btn soft small" onclick="openAuth()">Sign in to see your listings</button></div>`;
  } else if (!mine.length) {
    listingContainer.innerHTML = `<div class="empty">You haven’t listed any books yet.</div>`;
  } else {
    listingContainer.innerHTML = mine.map(book => `<div class="request"><div><strong>${escapeHTML(book.title)}</strong><small>${escapeHTML(book.status)} · ${escapeHTML(book.availability || "Available")}</small></div><div class="request-actions"><button class="btn soft small" onclick="editBook(${Number(book.id)})">Edit</button><button class="btn outline small" onclick="deleteBook(${Number(book.id)})">Delete</button></div></div>`).join("");
  }
}

function openAuth() {
  setAuthMode("login");
  document.getElementById("authModal").classList.add("show");
  document.getElementById("studentEmail").focus();
}

function closeAuth() {
  document.getElementById("authModal").classList.remove("show");
  document.getElementById("authForm").reset();
}

function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "register";
  document.getElementById("studentNameField").hidden = !registering;
  document.getElementById("studentName").required = registering;
  document.getElementById("studentPassword").autocomplete = registering ? "new-password" : "current-password";
  document.getElementById("authMessage").textContent = registering
    ? "Create an account to share books and manage requests."
    : "Sign in to list books and manage your exchanges.";
  document.getElementById("authSubmit").textContent = registering ? "Create account" : "Sign in";
  document.getElementById("loginTab").classList.toggle("active", !registering);
  document.getElementById("registerTab").classList.toggle("active", registering);
}

document.getElementById("authForm").addEventListener("submit", async event => {
  event.preventDefault();
  const body = {
    name: document.getElementById("studentName").value.trim(),
    email: document.getElementById("studentEmail").value.trim(),
    password: document.getElementById("studentPassword").value
  };
  const submitButton = document.getElementById("authSubmit");
  submitButton.disabled = true;
  try {
    const result = await api(authMode === "register" ? "/api/register" : "/api/login", {
      method: "POST", body: JSON.stringify(body)
    });
    profile = result.user;
    closeAuth();
    await refreshData();
    showToast(`Welcome${profile.name ? `, ${profile.name.split(/\s+/)[0]}` : ""}.`);
  } catch (error) {
    showToast(error.message);
  } finally {
    submitButton.disabled = false;
  }
});

function renderProfile() {
  const button = document.getElementById("accountBtn");
  if (!profile) {
    button.textContent = "Sign in";
    button.title = "Sign in or create a student account";
    button.onclick = openAuth;
    return;
  }
  button.textContent = `Hi, ${profile.name.split(/\s+/)[0]}`;
  button.title = "Sign out of BookBridge";
  button.onclick = async () => {
    try {
      await api("/api/logout", { method: "POST" });
      profile = null;
      requests = [];
      notifications = [];
      renderProfile();
      renderRequests();
      renderNotifications();
      renderDashboard();
      showToast("You are signed out.");
    } catch (error) {
      showToast(error.message);
    }
  };
  renderDashboard();
}

async function refreshData() {
  const container = document.getElementById("books");
  if (!books.length) container.innerHTML = `<div class="loading">Loading the community library…</div>`;
  try {
    const [me, loadedBooks, loadedStats, loadedWanted] = await Promise.all([
      api("/api/me"), api("/api/books"), api("/api/stats"), api("/api/book-requests")
    ]);
    profile = me.user;
    books = loadedBooks;
    stats = loadedStats;
    wantedRequests = loadedWanted;
    if (profile) {
      [requests, notifications] = await Promise.all([api("/api/requests"), api("/api/notifications")]);
    } else {
      requests = [];
      notifications = [];
    }
    renderProfile();
    renderBooks();
    renderHome();
    renderRequests();
    renderWantedRequests();
    renderNotifications();
    renderDashboard();
  } catch (error) {
    if (!books.length) container.innerHTML = `<div class="empty"><strong>Couldn’t load the library</strong><p>${escapeHTML(error.message)}</p><button class="btn soft small" onclick="refreshData()">Try again</button></div>`;
    showToast(error.message);
  }
}

async function refreshLiveData() {
  if (document.hidden) return;
  try {
    const [updatedStats, updatedBooks, updatedWanted] = await Promise.all([
      api("/api/stats"), api("/api/books"), api("/api/book-requests")
    ]);
    stats = updatedStats;
    books = updatedBooks;
    wantedRequests = updatedWanted;
    renderStats();
    if (profile) {
      [requests, notifications] = await Promise.all([api("/api/requests"), api("/api/notifications")]);
    }
    renderBooks();
    renderHome();
    renderRequests();
    renderWantedRequests();
    renderNotifications();
    renderDashboard();
  } catch (error) {
    console.error("Could not refresh BookBridge activity:", error);
  }
}

function exportData() {
  const data = { project: "BookBridge community listings", exportedAt: new Date().toISOString(), books, requests, wantedRequests };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "bookbridge-listings.json";
  anchor.click();
  URL.revokeObjectURL(url);
}

document.addEventListener("keydown", event => {
  if (event.key === "Escape") {
    closeAuth();
    closeBookDetails();
    document.getElementById("notificationPanel").hidden = true;
  }
});
document.addEventListener("click", event => {
  const wrap = document.querySelector(".notification-wrap");
  const target = event.target;
  const action = target instanceof Element ? target.closest("[data-action]") : null;
  if (action?.dataset.closeDetails !== undefined) closeBookDetails();
  if (action?.dataset.action === "wanted") requestWantedBook(action.dataset.title, action.dataset.author);
  if (action?.dataset.action === "list-copy") listCatalogBook(action.dataset.title, action.dataset.author);
  if (!wrap.contains(target)) {
    document.getElementById("notificationPanel").hidden = true;
    document.getElementById("notificationBtn").setAttribute("aria-expanded", "false");
  }
});

setAuthMode("login");
renderProfile();
renderBooks();
renderRequests();
renderNotifications();
renderDashboard();
refreshData();
setInterval(refreshLiveData, 20_000);
