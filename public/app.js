"use strict";

let books = [];
let requests = [];
let conversations = [];
let conversationMessages = [];
let conversationNextBefore = null;
let activeConversationId = null;
let wantedRequests = [];
let notifications = [];
let wishlist = [];
let recommendations = [];
let recommendationError = "";
let profile = null;
let stats = { books: 0, requests: 0, members: 0, completed: 0, recent: [], popular: [] };
let activeFilter = "All";
let catalogResults = [];
let catalogPage = 1;
let communityPage = 1;
let catalogTotal = 0;
let communitySearchResults = [];
let communitySearchTotal = 0;
let communitySearchError = "";
let communitySearchLoading = false;
const pageSize = 24;
let searchTimer = null;
let searchGeneration = 0;
let communitySearchGeneration = 0;
let authMode = "login";
let activeReviewBookId = null;
let devMode = false;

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

function parseServerDate(value) {
  const raw = String(value ?? "");
  if (!raw) return new Date();
  return new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw.replace(" ", "T")}Z`);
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
  queueCommunitySearch();
}

function clearFilters() {
  clearTimeout(searchTimer);
  searchGeneration += 1;
  communitySearchGeneration += 1;
  document.getElementById("search").value = "";
  document.getElementById("category").value = "All";
  document.getElementById("sort").value = "recent";
  activeFilter = "All";
  catalogResults = [];
  catalogTotal = 0;
  catalogPage = 1;
  communityPage = 1;
  updateSearchSuggestions("");
  document.querySelectorAll(".filter").forEach(item => item.classList.toggle("active", item.dataset.filter === "All"));
  loadCommunitySearch(1);
}

function queueCatalogSearch() {
  const query = document.getElementById("search").value.trim();
  clearTimeout(searchTimer);
  const generation = ++searchGeneration;
  const communityGeneration = ++communitySearchGeneration;
  catalogResults = [];
  catalogTotal = 0;
  catalogPage = 1;
  communityPage = 1;
  communitySearchResults = [];
  communitySearchTotal = 0;
  communitySearchLoading = true;
  updateSearchSuggestions(query);
  renderBooks();
  if (query.length >= 2) document.getElementById("resultCount").textContent = "Searching the library and public catalog…";
  searchTimer = setTimeout(() => {
    loadCommunitySearch(1, communityGeneration);
    if (query.length >= 2) loadCatalog(query, 1, generation);
  }, query.length >= 2 ? 350 : 150);
}

async function loadCatalog(query, page, generation = ++searchGeneration) {
  try {
    const result = await api(`/api/catalog?q=${encodeURIComponent(query)}&page=${page}`);
    if (generation !== searchGeneration || query !== document.getElementById("search").value.trim()) return;
    catalogResults = result.results;
    catalogTotal = result.total;
    catalogPage = result.page;
    updateSearchSuggestions(query);
    renderBooks();
    if (result.catalogOffline) {
      document.getElementById("resultCount").textContent =
        `${communitySearchTotal.toLocaleString()} community ${communitySearchTotal === 1 ? "book" : "books"} shown (public catalog offline)`;
    }
  } catch (error) {
    if (generation !== searchGeneration) return;
    catalogResults = [];
    catalogTotal = 0;
    renderBooks();
    if (communitySearchTotal > 0) {
      document.getElementById("resultCount").textContent =
        `${communitySearchTotal.toLocaleString()} community ${communitySearchTotal === 1 ? "book" : "books"} shown (public catalog offline)`;
    } else {
      document.getElementById("resultCount").textContent = error.message;
    }
  }
}

async function loadCommunitySearch(page = 1, generation = ++communitySearchGeneration) {
  const query = document.getElementById("search").value.trim();
  const parameters = new URLSearchParams({
    q: query,
    category: document.getElementById("category").value,
    availability: activeFilter,
    sort: document.getElementById("sort").value,
    page: String(page),
    limit: String(pageSize)
  });
  communitySearchLoading = true;
  try {
    const result = await api(`/api/books/search?${parameters.toString()}`);
    if (generation !== communitySearchGeneration) return;
    communitySearchResults = result.results;
    communitySearchTotal = result.total;
    communityPage = result.page;
    communitySearchError = "";
  } catch (error) {
    if (generation !== communitySearchGeneration) return;
    communitySearchResults = [];
    communitySearchTotal = 0;
    communitySearchError = error.message;
  } finally {
    if (generation === communitySearchGeneration) {
      communitySearchLoading = false;
      renderBooks();
      updateSearchSuggestions(query);
    }
  }
}

function queueCommunitySearch() {
  clearTimeout(searchTimer);
  const generation = ++searchGeneration;
  const communityGeneration = ++communitySearchGeneration;
  const query = document.getElementById("search").value.trim();
  catalogPage = 1;
  communityPage = 1;
  communitySearchLoading = true;
  renderBooks();
  searchTimer = setTimeout(() => {
    loadCommunitySearch(1, communityGeneration);
    if (query.length >= 2) loadCatalog(query, 1, generation);
  }, 100);
}

function changeCatalogPage(page) {
  const query = document.getElementById("search").value.trim();
  if (page < 1) return;
  if (query.length >= 2 && catalogTotal > 0) {
    const generation = searchGeneration;
    catalogPage = page;
    loadCatalog(query, page, generation);
    loadCommunitySearch(page, ++communitySearchGeneration);
  } else {
    loadCommunitySearch(page);
  }
}

function updateSearchSuggestions(query) {
  const datalist = document.getElementById("searchSuggestions");
  if (!datalist) return;
  const normalizedQuery = query.toLowerCase().trim();
  const candidates = [...catalogResults, ...books].filter(book => !normalizedQuery ||
    book.title.toLowerCase().includes(normalizedQuery) ||
    book.author.toLowerCase().includes(normalizedQuery) ||
    String(book.isbn || "").replace(/[\s-]/g, "").toLowerCase().includes(normalizedQuery.replace(/[\s-]/g, "")));
  const seen = new Set();
  datalist.replaceChildren();
  for (const book of candidates) {
    const key = `${book.title.toLowerCase()}|${book.author.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const option = document.createElement("option");
    option.value = book.title;
    option.label = `${book.author}${book.isbn ? ` · ISBN ${book.isbn}` : ""}`;
    datalist.append(option);
    if (seen.size >= 12) break;
  }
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
    action = `<div class="book-actions"><button class="btn soft small" data-action="wanted" data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">Request this book</button><button class="btn outline small" data-action="list-copy" data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}" data-isbn="${escapeHTML(book.isbn || "")}">List a copy</button></div>`;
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
  const reason = book.recommendationReason ? `<p class="recommendation-reason">${escapeHTML(book.recommendationReason)}</p>` : "";
  return `<article class="book"><button class="book-details" ${details} ${hasCopy ? 'aria-label="View details for ' + escapeHTML(book.title) + '"' : "disabled"}><div class="cover ${escapeHTML(book.tone || "green")}">${coverMarkup(book)}</div><h3>${escapeHTML(book.title)}</h3></button><div class="author">by ${escapeHTML(book.author)}${book.year ? ` · ${escapeHTML(book.year)}` : ""}</div><div class="book-meta"><span class="tag">${escapeHTML(book.category || "Catalog")}</span><span class="status">${escapeHTML(statusText)}</span></div>${availabilityBadge}${reason}${action}</article>`;
}

function renderBooks() {
  const query = document.getElementById("search").value.toLowerCase().trim();
  const category = document.getElementById("category").value;
  const sort = document.getElementById("sort").value;
  const normalizedQuery = query.replace(/[\s-]/g, "").toUpperCase();
  const communityMatches = communitySearchResults;
  let visibleBooks;

  if (query.length >= 2 && catalogResults.length) {
    visibleBooks = catalogResults.map(record => {
      const match = communityMatches.find(book => book.title.toLowerCase() === record.title.toLowerCase());
      return match ? { ...match, year: record.year, coverId: record.coverId } : record;
    });
    const shownIds = new Set(visibleBooks.filter(book => Number.isFinite(Number(book.id))).map(book => Number(book.id)));
    visibleBooks.push(...communityMatches.filter(book => !shownIds.has(Number(book.id))));
  } else {
    visibleBooks = communityMatches;
  }

  if (category !== "All") visibleBooks = visibleBooks.filter(book => book.category === category);
  if (activeFilter === "Exchange") visibleBooks = visibleBooks.filter(book => book.status === "Exchange");
  else if (activeFilter === "Available") visibleBooks = visibleBooks.filter(book => book.ownerId !== null && book.ownerId !== undefined && book.availability === "Available");
  else if (activeFilter === "Unavailable") visibleBooks = visibleBooks.filter(book => book.ownerId !== null && book.ownerId !== undefined && book.availability === "Unavailable");
  if (sort === "relevance" && query.length >= 2) {
    const relevance = book => {
      const title = book.title.toLowerCase();
      const author = book.author.toLowerCase();
      const isbn = String(book.isbn || "").replace(/[\s-]/g, "").toUpperCase();
      if (isbn && isbn === normalizedQuery) return 100;
      if (title === query) return 90;
      if (title.startsWith(query)) return 75;
      if (title.includes(query)) return 60;
      if (author.startsWith(query)) return 45;
      if (author.includes(query)) return 35;
      return 0;
    };
    visibleBooks.sort((a, b) => relevance(b) - relevance(a));
  }
  if (sort === "title") visibleBooks.sort((a, b) => a.title.localeCompare(b.title));
  if (sort === "author") visibleBooks.sort((a, b) => a.author.localeCompare(b.author));
  if (sort === "recent") visibleBooks.sort((a, b) =>
    (Date.parse(b.createdAt || "") || Number(b.id) || 0) - (Date.parse(a.createdAt || "") || Number(a.id) || 0));
  if (sort === "popular") visibleBooks.sort((a, b) => Number(b.requestCount || 0) - Number(a.requestCount || 0));

  const externalSearchActive = query.length >= 2 && catalogTotal > 0;
  const pageCount = Math.max(1, Math.ceil(Math.max(
    externalSearchActive ? catalogTotal : 0,
    communitySearchTotal
  ) / pageSize));
  const currentPage = externalSearchActive ? catalogPage : communityPage;
  const pageBooks = visibleBooks;
  document.getElementById("resultCount").textContent = externalSearchActive
    ? `${catalogTotal.toLocaleString()} catalog records · ${communitySearchTotal.toLocaleString()} community matches · page ${catalogPage}`
    : `${communitySearchTotal.toLocaleString()} ${communitySearchTotal === 1 ? "book" : "books"} shown`;
  const container = document.getElementById("books");
  container.innerHTML = communitySearchLoading && !pageBooks.length && !catalogResults.length
    ? `<div class="loading">Searching the library…</div>`
    : communitySearchError && !pageBooks.length
      ? `<div class="empty"><strong>Couldn’t search the library</strong><p>${escapeHTML(communitySearchError)}</p><button class="btn soft small" onclick="queueCommunitySearch()">Try again</button></div>`
      : pageBooks.length
        ? pageBooks.map(bookCard).join("")
        : `<div class="empty"><div style="font-size:35px">🔎</div><strong>No books to show</strong><p>${query.length >= 2 ? "No matching books found by title, author, or ISBN. Try another search." : "No listings match these filters."}</p><button class="btn soft small" onclick="clearFilters()">Clear filters</button></div>`;

  document.getElementById("catalogPagination").hidden = pageCount <= 1;
  document.getElementById("previousPage").disabled = currentPage <= 1;
  document.getElementById("nextPage").disabled = currentPage >= pageCount;
  document.getElementById("pageLabel").textContent = `Page ${currentPage.toLocaleString()} of ${pageCount.toLocaleString()}`;
  updateSearchSuggestions(query);
  renderDashboard();
}

function renderWishlist() {
  const container = document.getElementById("wishlistBooks");
  if (!profile) {
    container.innerHTML = `<div class="empty"><strong>Sign in to see your wishlist</strong><p>Save community books to keep track of them.</p><button class="btn soft small" onclick="openAuth()">Sign in</button></div>`;
    return;
  }
  if (!wishlist.length) {
    container.innerHTML = `<div class="empty"><strong>Your wishlist is empty</strong><p>Open a book's details and choose Add to Wishlist to save it here.</p><button class="btn soft small" onclick="goTo('library')">Browse the library</button></div>`;
    return;
  }
  container.innerHTML = wishlist.map(book => `
    <article class="book">
      <button class="book-details" onclick="openBookDetails(${Number(book.id)})" aria-label="View details for ${escapeHTML(book.title)}">
        <div class="cover ${escapeHTML(book.tone || "green")}">${coverMarkup(book)}</div>
        <h3>${escapeHTML(book.title)}</h3>
      </button>
      <div class="author">by ${escapeHTML(book.author)}</div>
      <div class="book-meta"><span class="tag">${escapeHTML(book.category)}</span></div>
      <span class="availability ${book.communityAvailable ? "" : "unavailable"}">${book.communityAvailable ? "● Community copy available" : "● No available community copy"}</span>
      <div class="book-actions" style="margin-top:10px">
        <button class="btn soft small" onclick="openBookDetails(${Number(book.id)})">View details</button>
        <button class="btn outline small" onclick="removeFromWishlist(${Number(book.id)})">Remove</button>
      </div>
    </article>
  `).join("");
}

function renderRecommendations() {
  const container = document.getElementById("recommendedBooks");
  if (recommendationError) {
    container.innerHTML = `<div class="empty"><strong>Recommendations unavailable</strong><p>${escapeHTML(recommendationError)}</p></div>`;
    return;
  }
  if (!recommendations.length) {
    container.innerHTML = `<div class="empty"><strong>No recommendations yet</strong><p>Try the library search; available community picks will appear here when there are matches.</p></div>`;
    return;
  }
  container.innerHTML = recommendations.map(book => bookCard(book)).join("");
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
  renderRecommendations();
  renderStats();
}

function renderStats() {
  document.getElementById("totalBooks").textContent = Number(stats.books || 0).toLocaleString();
  document.getElementById("totalRequests").textContent = Number(stats.requests || 0).toLocaleString();
  document.getElementById("totalMembers").textContent = Number(stats.members || 0).toLocaleString();
  document.getElementById("totalCompleted").textContent = Number(stats.completed || 0).toLocaleString();
}

function openBookDetails(id) {
  const book = books.find(item => Number(item.id) === Number(id))
    || communitySearchResults.find(item => Number(item.id) === Number(id))
    || recommendations.find(item => Number(item.id) === Number(id));
  if (!book) return;
  activeReviewBookId = Number(book.id);
  const isAvailable = book.availability === "Available";
  const isWishlisted = wishlist.some(item => Number(item.id) === Number(book.id));
  const requested = requests.some(item => item.mine && Number(item.bookId) === Number(book.id));
  const ownerActions = book.mine
    ? `<div class="form-actions"><button class="btn primary" onclick="closeBookDetails();editBook(${Number(book.id)})">Edit listing</button><button class="btn outline" onclick="closeBookDetails();deleteBook(${Number(book.id)})">Delete listing</button></div>`
    : requested
      ? `<button class="btn soft" disabled>Request sent</button>`
      : isAvailable
        ? `<button class="btn primary" onclick="closeBookDetails();requestBook(${Number(book.id)})">Request this copy</button>`
        : `<button class="btn primary" data-action="wanted" data-close-details data-title="${escapeHTML(book.title)}" data-author="${escapeHTML(book.author)}">Request when available</button>`;
  const image = book.coverUrl ? `<img class="details-cover" src="${escapeHTML(book.coverUrl)}" alt="Cover of ${escapeHTML(book.title)}">` : "";
  const wishlistAction = profile
    ? `<button class="btn soft" id="wishlistDetailButton" onclick="toggleWishlist(${Number(book.id)})">${isWishlisted ? "Remove from Wishlist" : "Add to Wishlist"}</button>`
    : `<button class="btn soft" onclick="closeBookDetails();openAuth()">Sign in to add to Wishlist</button>`;
  const reportForm = book.ownerId && !book.mine
    ? profile
      ? `<form class="listing-report-form" id="listingReportForm" data-book-id="${Number(book.id)}"><h3>Report this listing</h3><label for="reportReason">Reason</label><select id="reportReason" required><option value="">Choose a reason</option><option>Inappropriate</option><option>Misleading</option><option>Unavailable</option><option>Other</option></select><label for="reportDetails">Details (optional)</label><textarea id="reportDetails" maxlength="500" rows="2" placeholder="Share helpful context"></textarea><button class="btn outline small" type="submit">Submit report</button></form>`
      : `<p class="notice">Sign in to report an inappropriate listing.</p>`
    : "";
  document.getElementById("bookDetails").innerHTML = `${image}<div class="kicker">Book details</div><h2 id="detailsTitle">${escapeHTML(book.title)}</h2><p class="sub">by ${escapeHTML(book.author)}${book.isbn ? ` · ISBN ${escapeHTML(book.isbn)}` : ""}</p><p><span class="tag">${escapeHTML(book.category)}</span> <span class="availability ${isAvailable ? "" : "unavailable"}">${isAvailable ? "Available" : "Unavailable"}</span></p><p>${escapeHTML(book.description || "No additional details provided.")}</p><p class="notice">Listed by ${escapeHTML(book.ownerName || "BookBridge member")} · ${new Date(book.createdAt).toLocaleDateString()}</p><div class="form-actions">${ownerActions}${wishlistAction}</div>${reportForm}<section class="review-section" id="reviewSection"><h3>Book reviews</h3><div class="loading">Loading reviews…</div></section>`;
  document.getElementById("detailsModal").classList.add("show");
  loadBookReviews(activeReviewBookId);
  if (profile) {
    api(`/api/books/${activeReviewBookId}/view`, { method: "POST" })
      .catch(error => console.error("Could not record book view:", error));
  }
}

function closeBookDetails() {
  document.getElementById("detailsModal").classList.remove("show");
}

function renderBookReviews(data, page) {
  const section = document.getElementById("reviewSection");
  if (!section) return;
  const average = Number(data.averageRating || 0);
  const stars = "★".repeat(Math.round(average)) + "☆".repeat(5 - Math.round(average));
  const reviews = data.reviews.length
    ? `<div class="review-list">${data.reviews.map(review => {
      const date = new Date(review.createdAt);
      return `<article class="review-item"><div class="review-item-head"><div><strong>${escapeHTML(review.reviewerName)}</strong><div class="review-stars" aria-label="${Number(review.rating)} out of 5 stars">${"★".repeat(Number(review.rating))}${"☆".repeat(5 - Number(review.rating))}</div></div><time datetime="${escapeHTML(date.toISOString())}">${escapeHTML(date.toLocaleDateString())}</time></div><p class="review-content">${escapeHTML(review.content)}</p></article>`;
    }).join("")}</div>`
    : `<div class="empty">No reviews yet. Be the first to share your thoughts.</div>`;
  const mine = data.mine;
  const form = profile
    ? `<form class="review-form" id="reviewForm" data-review-id="${mine ? Number(mine.id) : ""}"><h4>${mine ? "Edit your review" : "Write a review"}</h4><label for="reviewRating">Rating</label><select class="field" id="reviewRating" required>${[5, 4, 3, 2, 1].map(rating => `<option value="${rating}" ${Number(mine?.rating || 5) === rating ? "selected" : ""}>${rating} star${rating === 1 ? "" : "s"}</option>`).join("")}</select><label for="reviewContent">Your review</label><textarea class="field" id="reviewContent" minlength="10" maxlength="1200" rows="3" required placeholder="Write at least 10 characters">${escapeHTML(mine?.content || "")}</textarea><div class="form-actions"><button class="btn primary" type="submit">${mine ? "Save changes" : "Post review"}</button>${mine ? `<button class="btn outline" type="button" onclick="deleteMyReview(${Number(mine.id)})">Delete review</button>` : ""}</div></form>`
    : `<div class="empty"><p>Sign in to rate this book and write a review.</p><button class="btn soft small" onclick="closeBookDetails();openAuth()">Sign in</button></div>`;
  const pagination = data.pageCount > 1
    ? `<div class="review-pagination"><button class="btn outline small" onclick="loadBookReviews(${Number(activeReviewBookId)},${page - 1})" ${page <= 1 ? "disabled" : ""}>Previous</button><span>Page ${page} of ${data.pageCount}</span><button class="btn outline small" onclick="loadBookReviews(${Number(activeReviewBookId)},${page + 1})" ${page >= data.pageCount ? "disabled" : ""}>Next</button></div>`
    : "";
  section.innerHTML = `<h3>Book reviews</h3><div class="review-summary"><span class="review-stars">${stars}</span><strong>${average.toFixed(1)}</strong><span>${Number(data.total)} rating${Number(data.total) === 1 ? "" : "s"}</span></div>${form}${reviews}${pagination}`;
}

async function loadBookReviews(bookId, page = 1) {
  const section = document.getElementById("reviewSection");
  if (!section) return;
  section.innerHTML = `<h3>Book reviews</h3><div class="loading">Loading reviews…</div>`;
  try {
    const data = await api(`/api/books/${bookId}/reviews?page=${page}&limit=5`);
    if (Number(bookId) !== activeReviewBookId) return;
    renderBookReviews(data, data.page);
  } catch (error) {
    section.innerHTML = `<h3>Book reviews</h3><div class="empty">${escapeHTML(error.message)}</div>`;
  }
}

async function toggleWishlist(bookId) {
  if (!profile) {
    openAuth();
    return;
  }
  const saved = wishlist.some(item => Number(item.id) === Number(bookId));
  try {
    if (saved) await api(`/api/wishlist/${bookId}`, { method: "DELETE" });
    else await api("/api/wishlist", { method: "POST", body: JSON.stringify({ bookId }) });
    wishlist = await api("/api/wishlist");
    renderWishlist();
    renderBooks();
    const detailButton = document.getElementById("wishlistDetailButton");
    if (detailButton) detailButton.textContent = saved ? "Add to Wishlist" : "Remove from Wishlist";
    try {
      const result = await api("/api/recommendations");
      recommendations = result.recommendations || [];
      recommendationError = "";
    } catch (error) {
      recommendations = [];
      recommendationError = error.message;
    }
    renderRecommendations();
    showToast(saved ? "Removed from your wishlist." : "Added to your wishlist.");
  } catch (error) {
    showToast(error.message);
  }
}

async function removeFromWishlist(bookId) {
  try {
    await api(`/api/wishlist/${bookId}`, { method: "DELETE" });
    wishlist = wishlist.filter(item => Number(item.id) !== Number(bookId));
    renderWishlist();
    renderBooks();
    const result = await api("/api/recommendations").catch(error => ({ error }));
    recommendations = result.recommendations || [];
    recommendationError = result.error?.message || "";
    renderRecommendations();
    showToast("Removed from your wishlist.");
  } catch (error) {
    showToast(error.message);
  }
}

document.addEventListener("submit", async event => {
  if (event.target.id === "messageForm") {
    event.preventDefault();
    if (!activeConversationId || !profile) return;
    const form = event.target;
    const composer = document.getElementById("messageComposer");
    const button = form.querySelector('button[type="submit"]');
    const content = composer.value.trim();
    if (!content) return;
    button.disabled = true;
    try {
      await api(`/api/conversations/${activeConversationId}/messages`, {
        method: "POST",
        body: JSON.stringify({ content })
      });
      composer.value = "";
      await loadConversationMessages(activeConversationId, true);
    } catch (error) {
      showToast(error.message);
    } finally {
      button.disabled = false;
    }
    return;
  }
  if (event.target.id === "listingReportForm") {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      await api(`/api/books/${form.dataset.bookId}/report`, {
        method: "POST",
        body: JSON.stringify({
          reason: document.getElementById("reportReason").value,
          details: document.getElementById("reportDetails").value.trim()
        })
      });
      form.innerHTML = `<p class="notice">Thank you. Your report has been sent to the BookBridge team.</p>`;
      showToast("Listing reported.");
    } catch (error) {
      showToast(error.message);
    } finally {
      if (button.isConnected) button.disabled = false;
    }
    return;
  }
  if (event.target.id !== "reviewForm") return;
  event.preventDefault();
  const bookId = activeReviewBookId;
  if (!profile || !bookId) return;
  const reviewId = event.target.dataset.reviewId;
  const body = JSON.stringify({
    rating: Number(document.getElementById("reviewRating").value),
    content: document.getElementById("reviewContent").value.trim()
  });
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    await api(reviewId ? `/api/reviews/${reviewId}` : `/api/books/${bookId}/reviews`, {
      method: reviewId ? "PATCH" : "POST", body
    });
    await loadBookReviews(bookId, 1);
    showToast(reviewId ? "Review updated." : "Review posted.");
  } catch (error) {
    showToast(error.message);
  } finally {
    button.disabled = false;
  }
});

async function deleteMyReview(reviewId) {
  if (!confirm("Delete your review?")) return;
  try {
    await api(`/api/reviews/${reviewId}`, { method: "DELETE" });
    await loadBookReviews(activeReviewBookId, 1);
    showToast("Review deleted.");
  } catch (error) {
    showToast(error.message);
  }
}

async function editBook(id) {
  const book = books.find(item => Number(item.id) === Number(id));
  if (!book || !book.mine) return;
  document.getElementById("bookId").value = String(book.id);
  document.getElementById("title").value = book.title;
  document.getElementById("author").value = book.author;
  document.getElementById("isbn").value = book.isbn || "";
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

function listCatalogBook(title, author, isbn = "") {
  resetBookForm();
  document.getElementById("title").value = String(title || "").slice(0, 100);
  document.getElementById("author").value = String(author || "").slice(0, 80);
  document.getElementById("isbn").value = String(isbn || "").slice(0, 20);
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
    else if (request.status === "Accepted") action = `<button class="btn soft small" onclick="updateRequest(${Number(request.id)},'Completed')">Mark complete</button>${request.conversationId ? `<button class="btn outline small" onclick="openConversation(${Number(request.conversationId)}, true)">Open chat</button>` : ""}`;
    else if (request.status === "Completed" && request.conversationId) action = `<button class="btn outline small" onclick="openConversation(${Number(request.conversationId)}, true)">Open chat</button>`;
    const otherPerson = request.mine ? `Requested from ${escapeHTML(request.ownerName || "community")}` : `Requested by ${escapeHTML(request.requesterName)}`;
    return `<div class="request"><div><strong>${escapeHTML(request.title)}</strong><small>${otherPerson} · ${new Date(request.createdAt).toLocaleDateString()}</small></div><div class="request-actions"><span class="badge ${request.status === "Accepted" ? "accepted" : ""}">${escapeHTML(request.status)}</span>${action}</div></div>`;
  }).join("");
}

function renderConversations() {
  const unreadTotal = conversations.reduce((total, item) => total + Number(item.unreadCount || 0), 0);
  const unreadBadge = document.getElementById("messageUnreadCount");
  unreadBadge.hidden = !unreadTotal;
  unreadBadge.textContent = String(unreadTotal);
  const list = document.getElementById("conversationList");
  if (!profile) {
    list.innerHTML = `<div class="empty"><strong>Sign in to view messages</strong><p>Only accepted exchange participants can chat.</p><button class="btn soft small" onclick="openAuth()">Sign in</button></div>`;
  } else if (!conversations.length) {
    list.innerHTML = `<div class="empty">No accepted exchange conversations yet.</div>`;
  } else {
    list.innerHTML = conversations.map(item => `<button class="conversation-item ${Number(item.id) === activeConversationId ? "active" : ""}" type="button" data-conversation-id="${Number(item.id)}">
      <span class="conversation-top"><strong>${escapeHTML(item.peerName)}</strong>${Number(item.unreadCount) ? `<span class="unread-badge">${Number(item.unreadCount)}</span>` : ""}</span>
      <small>${escapeHTML(item.title)} · ${escapeHTML(item.status)}</small>
      <small>${escapeHTML(item.lastMessage || "Start the conversation")}</small>
    </button>`).join("");
  }
  renderConversationMessages();
}

function renderConversationMessages(scrollToBottom = true) {
  const header = document.getElementById("chatHeader");
  const history = document.getElementById("messageHistory");
  const form = document.getElementById("messageForm");
  const active = conversations.find(item => Number(item.id) === activeConversationId);
  form.hidden = !profile || !active;
  if (!profile) {
    header.innerHTML = `<strong>Sign in to chat</strong><small>Messages are available only to exchange participants.</small>`;
    history.innerHTML = `<div class="empty">Sign in to view your exchange conversations.</div>`;
    return;
  }
  if (!active) {
    header.innerHTML = `<strong>Select a conversation</strong><small>Messages are available after an exchange is accepted.</small>`;
    history.innerHTML = `<div class="empty">Your accepted exchange conversations will appear here.</div>`;
    return;
  }
  header.innerHTML = `<strong>${escapeHTML(active.title)}</strong><small>Conversation with ${escapeHTML(active.peerName)} · ${escapeHTML(active.status)}</small>`;
  const loadOlderButton = conversationNextBefore
    ? `<button class="btn outline small" type="button" data-load-older style="align-self:center">Load earlier messages</button>`
    : "";
  history.innerHTML = loadOlderButton + (conversationMessages.length
    ? conversationMessages.map(message => {
      const time = parseServerDate(message.createdAt);
      return `<article class="chat-message ${message.mine ? "mine" : ""}"><strong>${escapeHTML(message.senderName)}</strong><p>${escapeHTML(message.content)}</p><time datetime="${escapeHTML(time.toISOString())}">${escapeHTML(time.toLocaleString())}</time></article>`;
    }).join("")
    : `<div class="empty">No messages yet. Start the conversation about this exchange.</div>`);
  if (scrollToBottom) history.scrollTop = history.scrollHeight;
}

async function loadConversations() {
  if (!profile) {
    conversations = [];
    conversationMessages = [];
    conversationNextBefore = null;
    activeConversationId = null;
    renderConversations();
    return;
  }
  conversations = await api("/api/conversations");
  if (activeConversationId && !conversations.some(item => Number(item.id) === activeConversationId)) {
    activeConversationId = null;
    conversationMessages = [];
    conversationNextBefore = null;
  }
  renderConversations();
}

async function loadConversationMessages(conversationId, markRead = false) {
  const data = await api(`/api/conversations/${conversationId}/messages?limit=100`);
  if (Number(conversationId) !== activeConversationId) return;
  const history = document.getElementById("messageHistory");
  const wasNearBottom = history.scrollHeight - history.scrollTop - history.clientHeight < 30;
  conversationMessages = data.messages;
  conversationNextBefore = data.nextBefore;
  renderConversationMessages(wasNearBottom);
  if (markRead && wasNearBottom && profile) {
    await api(`/api/conversations/${conversationId}/read`, { method: "PATCH" });
    await loadConversations();
  }
}

async function loadOlderConversationMessages() {
  if (!activeConversationId || !conversationNextBefore) return;
  const conversationId = activeConversationId;
  const history = document.getElementById("messageHistory");
  const oldHeight = history.scrollHeight;
  const oldTop = history.scrollTop;
  const data = await api(`/api/conversations/${conversationId}/messages?limit=100&before=${conversationNextBefore}`);
  if (conversationId !== activeConversationId) return;
  conversationMessages = [...data.messages, ...conversationMessages];
  conversationNextBefore = data.nextBefore;
  renderConversationMessages(false);
  history.scrollTop = oldTop + history.scrollHeight - oldHeight;
}

async function openConversation(conversationId, scrollToMessages = false) {
  activeConversationId = Number(conversationId);
  conversationMessages = [];
  conversationNextBefore = null;
  renderConversations();
  if (scrollToMessages) goTo("messages");
  try {
    await loadConversationMessages(activeConversationId, true);
  } catch (error) {
    showToast(error.message);
  }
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
      isbn: document.getElementById("isbn").value.trim(),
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
    listingContainer.innerHTML = mine.map(book => {
      const currentAvailability = book.availability || "Available";
      const nextAvailability = currentAvailability === "Available" ? "Unavailable" : "Available";
      const toggleLabel = currentAvailability === "Available" ? "Mark unavailable" : "Mark available";
      return `<div class="request"><div><strong>${escapeHTML(book.title)}</strong><small>${escapeHTML(book.status)} · ${escapeHTML(currentAvailability)}</small></div><div class="request-actions"><button class="btn outline small" onclick="toggleBookAvailability(${Number(book.id)}, '${nextAvailability}')">${toggleLabel}</button><button class="btn soft small" onclick="editBook(${Number(book.id)})">Edit</button><button class="btn outline small" onclick="deleteBook(${Number(book.id)})">Delete</button></div></div>`;
    }).join("");
  }
}

async function toggleBookAvailability(id, nextAvailability) {
  try {
    await api(`/api/books/${id}`, {
      method: "PATCH",
      body: JSON.stringify({ availability: nextAvailability })
    });
    await refreshData();
    showToast(`Listing marked ${nextAvailability.toLowerCase()}.`);
  } catch (error) {
    showToast(error.message);
  }
}

function openAuth() {
  setAuthMode("login");
  document.getElementById("authModal").classList.add("show");
  document.getElementById("studentEmail").focus();
}

function resetAuthNotice() {
  const notice = document.getElementById("authDevNotice");
  if (!notice) return null;
  notice.hidden = true;
  notice.style.background = "";
  notice.style.color = "";
  notice.style.borderColor = "";
  notice.replaceChildren();
  return notice;
}

function closeAuth() {
  document.getElementById("authModal").classList.remove("show");
  document.getElementById("authForm").reset();
  resetAuthNotice();
}

function setAuthMode(mode) {
  authMode = mode;
  const registering = mode === "register";
  resetAuthNotice();
  document.getElementById("studentNameField").hidden = !registering;
  document.getElementById("studentName").required = registering;
  document.getElementById("studentPassword").autocomplete = registering ? "new-password" : "current-password";
  document.getElementById("forgotPasswordLink").hidden = registering;
  const resendLink = document.getElementById("resendVerifyLink");
  if (resendLink) resendLink.hidden = registering;
  document.getElementById("authMessage").textContent = registering
    ? "Create an account to share books and manage requests. We’ll send you an email verification link."
    : "Sign in to list books and manage your exchanges.";
  document.getElementById("authSubmit").textContent = registering ? "Create account" : "Sign in";
  document.getElementById("loginTab").classList.toggle("active", !registering);
  document.getElementById("registerTab").classList.toggle("active", registering);
  const demoBox = document.getElementById("demoAccountsBox");
  if (demoBox) demoBox.hidden = !devMode || registering;
}

function fillDemoAccount(email) {
  setAuthMode("login");
  document.getElementById("studentEmail").value = email;
  document.getElementById("studentPassword").value = "StudentPass@2026";
  document.getElementById("authSubmit").focus();
}

function safeDevHref(rawUrl) {
  try {
    const parsed = new URL(rawUrl, location.origin);
    if (parsed.origin === location.origin && ["/verify-email", "/dev/mailbox", "/account-recovery"].includes(parsed.pathname)) {
      return parsed.pathname + parsed.search;
    }
  } catch {}
  return "";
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
  const notice = resetAuthNotice();
  try {
    const result = await api(authMode === "register" ? "/api/register" : "/api/login", {
      method: "POST", body: JSON.stringify(body)
    });
    if (authMode === "register" && result.verificationRequired) {
      const verifyHref = result.devVerificationUrl ? safeDevHref(result.devVerificationUrl) : "";
      const mailboxHref = result.devMailboxUrl ? safeDevHref(result.devMailboxUrl) : "";
      if (notice && (verifyHref || mailboxHref)) {
        notice.replaceChildren();
        const text = document.createTextNode(
          verifyHref
            ? "Local dev mode (no SMTP configured): "
            : "Account check complete. If verification is needed, check the "
        );
        notice.append(text);
        if (verifyHref) {
          const verifyLink = document.createElement("a");
          verifyLink.href = verifyHref;
          verifyLink.style.fontWeight = "800";
          verifyLink.style.color = "var(--green)";
          verifyLink.textContent = "Click here to verify your email";
          notice.append(verifyLink);
        }
        if (mailboxHref) {
          notice.append(document.createTextNode(verifyHref ? " or open the " : ""));
          const mailboxLink = document.createElement("a");
          mailboxLink.href = mailboxHref;
          mailboxLink.style.fontWeight = "800";
          mailboxLink.style.color = "var(--green)";
          mailboxLink.textContent = "Local Dev Mailbox";
          notice.append(mailboxLink);
        }
        notice.append(document.createTextNode("."));
        notice.hidden = false;
        showToast("Account created! Verify your email using the link in the dialog.");
      } else {
        if (notice) {
          notice.replaceChildren(document.createTextNode(
            `Verification link sent to ${body.email}. Check your inbox (and Spam folder), click the link to activate your account, then sign in.`
          ));
          notice.hidden = false;
        }
        showToast("Verification email sent! Check your inbox and Spam folder before signing in.");
      }
      return;
    }
    profile = result.user;
    closeAuth();
    await refreshData();
    showToast(`Welcome${profile.name ? `, ${profile.name.split(/\s+/)[0]}` : ""}.`);
  } catch (error) {
    if (notice) {
      notice.style.background = "#fff2f0";
      notice.style.color = "#8d2f29";
      notice.style.borderColor = "#f3c7c2";
      notice.replaceChildren(document.createTextNode(error.message));
      if (/verify your email/i.test(error.message) && body.email) {
        notice.append(document.createTextNode(" "));
        const resendBtn = document.createElement("button");
        resendBtn.type = "button";
        resendBtn.className = "btn outline small";
        resendBtn.style.marginTop = "8px";
        resendBtn.style.width = "auto";
        resendBtn.textContent = "Resend verification email";
        resendBtn.onclick = async () => {
          resendBtn.disabled = true;
          try {
            const res = await api("/api/resend-verification", { method: "POST", body: JSON.stringify({ email: body.email }) });
            notice.style.background = "";
            notice.style.color = "";
            notice.style.borderColor = "";
            notice.replaceChildren(document.createTextNode(res.message || `Verification link sent to ${body.email}. Check your inbox and Spam folder.`));
            showToast("Verification email sent. Check your inbox and Spam folder.");
          } catch (resendError) {
            showToast(resendError.message);
            resendBtn.disabled = false;
          }
        };
        notice.append(document.createElement("br"), resendBtn);
      }
      notice.hidden = false;
    }
    showToast(error.message);
  } finally {
    submitButton.disabled = false;
  }
});

function renderProfile() {
  const button = document.getElementById("accountBtn");
  if (!profile) {
    button.textContent = "Login";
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
      conversations = [];
      conversationMessages = [];
      conversationNextBefore = null;
      activeConversationId = null;
      notifications = [];
      wishlist = [];
      recommendations = [];
      recommendationError = "";
      renderProfile();
      renderRequests();
      renderConversations();
      renderNotifications();
      renderDashboard();
      renderWishlist();
      renderHome();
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
    const [me, loadedBooks, loadedStats, loadedWanted, recommendationResult] = await Promise.all([
      api("/api/me"), api("/api/books"), api("/api/stats"), api("/api/book-requests"),
      api("/api/recommendations").then(data => ({ data })).catch(error => ({ error }))
    ]);
    profile = me.user;
    devMode = Boolean(me.devMode);
    const demoBox = document.getElementById("demoAccountsBox");
    if (demoBox) demoBox.hidden = !devMode || authMode === "register";
    books = loadedBooks;
    stats = loadedStats;
    wantedRequests = loadedWanted;
    recommendations = recommendationResult.data?.recommendations || [];
    recommendationError = recommendationResult.error?.message || "";
    if (profile) {
      [requests, notifications, wishlist, conversations] = await Promise.all([
        api("/api/requests"), api("/api/notifications"), api("/api/wishlist"), api("/api/conversations")
      ]);
    } else {
      requests = [];
      notifications = [];
      wishlist = [];
      conversations = [];
      conversationMessages = [];
      conversationNextBefore = null;
      activeConversationId = null;
    }
    await loadCommunitySearch(1);
    renderProfile();
    renderBooks();
    renderHome();
    renderWishlist();
    renderRequests();
    renderWantedRequests();
    renderNotifications();
    renderConversations();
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
      [requests, notifications, conversations] = await Promise.all([
        api("/api/requests"), api("/api/notifications"), api("/api/conversations")
      ]);
      if (activeConversationId) await loadConversationMessages(activeConversationId, true);
    }
    await loadCommunitySearch(communityPage);
    renderBooks();
    renderHome();
    renderRequests();
    renderWantedRequests();
    renderNotifications();
    renderConversations();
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
  const conversationButton = target instanceof Element ? target.closest("[data-conversation-id]") : null;
  const loadOlderButton = target instanceof Element ? target.closest("[data-load-older]") : null;
  if (conversationButton) openConversation(Number(conversationButton.dataset.conversationId));
  if (loadOlderButton) loadOlderConversationMessages().catch(error => showToast(error.message));
  if (action?.dataset.closeDetails !== undefined) closeBookDetails();
  if (action?.dataset.action === "wanted") requestWantedBook(action.dataset.title, action.dataset.author);
  if (action?.dataset.action === "list-copy") listCatalogBook(action.dataset.title, action.dataset.author, action.dataset.isbn);
  if (!wrap.contains(target)) {
    document.getElementById("notificationPanel").hidden = true;
    document.getElementById("notificationBtn").setAttribute("aria-expanded", "false");
  }
});

setAuthMode("login");
renderProfile();
renderBooks();
renderWishlist();
renderRequests();
renderConversations();
renderNotifications();
renderDashboard();
refreshData();
if (new URLSearchParams(location.search).get("login") === "1") {
  history.replaceState(null, "", "/");
  openAuth();
}
setInterval(refreshLiveData, 20_000);
setInterval(() => {
  if (document.hidden || !profile || !activeConversationId) return;
  loadConversationMessages(activeConversationId, true)
    .catch(error => console.error("Could not refresh exchange messages:", error));
}, 5_000);
