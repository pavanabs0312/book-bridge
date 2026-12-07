const adminApi = async (route, options = {}) => {
  const headers = { ...(options.body ? { "Content-Type": "application/json" } : {}), ...options.headers };
  const response = await fetch(route, {
    ...options,
    headers,
    credentials: "same-origin",
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  });
  const data = response.headers.get("content-type")?.includes("application/json") ? await response.json() : null;
  if (!response.ok) throw new Error(data?.error || "The request could not be completed.");
  return data;
};

const escapeText = value => String(value ?? "").replace(/[&<>"']/g, character => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[character]);
const dateText = value => {
  if (!value) return "—";
  const raw = String(value);
  return new Date(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw.replace(" ", "T")}Z`).toLocaleString();
};
const loginPane = document.getElementById("loginPane");
const adminApp = document.getElementById("adminApp");
const loginMessage = document.getElementById("loginMessage");
const appMessage = document.getElementById("appMessage");
let currentAdmin = null;
let analytics = null;
let userPage = 1;
let bookPage = 1;
let reportPage = 1;

function showMessage(element, message, type = "error") {
  element.textContent = message;
  element.className = `message ${type}`;
  element.hidden = false;
}

function clearMessage(element) {
  element.hidden = true;
  element.textContent = "";
}

function showAdmin(admin) {
  currentAdmin = admin;
  document.getElementById("adminName").textContent = `${admin.name} · Administrator`;
  document.getElementById("adminTopActions").hidden = false;
  loginPane.hidden = true;
  adminApp.hidden = false;
  loadAnalytics().catch(error => showMessage(appMessage, error.message));
}

function metricCard(label, value) {
  return `<article class="metric"><span class="metric-label">${escapeText(label)}</span><strong class="metric-value">${Number(value || 0).toLocaleString()}</strong></article>`;
}

function monthSeries(entries, from, to) {
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  const values = new Map(entries.map(entry => [entry.month, Number(entry.total)]));
  const months = [];
  const cursor = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const last = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), 1));
  while (cursor <= last) {
    const key = cursor.toISOString().slice(0, 7);
    months.push({ label: key, value: values.get(key) || 0 });
    cursor.setUTCMonth(cursor.getUTCMonth() + 1);
  }
  return months;
}

function drawBarChart(element, entries, options = {}) {
  if (!entries.length || entries.every(entry => !Number(entry.value))) {
    element.innerHTML = `<div class="chart-empty">No activity in this date range</div>`;
    return;
  }
  const width = Math.max(360, element.clientWidth || 440);
  const height = 205;
  const left = 32;
  const bottom = 35;
  const top = 14;
  const chartHeight = height - top - bottom;
  const chartWidth = width - left - 12;
  const max = Math.max(1, ...entries.map(entry => Number(entry.value)));
  const slot = chartWidth / entries.length;
  const barWidth = Math.max(5, Math.min(24, slot * .58));
  const bars = entries.map((entry, index) => {
    const x = left + slot * index + (slot - barWidth) / 2;
    const barHeight = Math.max(1, (Number(entry.value) / max) * chartHeight);
    const y = top + chartHeight - barHeight;
    const label = options.monthLabels ? entry.label.slice(5) : entry.label;
    return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${barHeight.toFixed(1)}" rx="4" fill="${options.color || "#315c46"}"><title>${escapeText(entry.label)}: ${Number(entry.value)}</title></rect><text x="${(x + barWidth / 2).toFixed(1)}" y="${height - 10}" text-anchor="middle" fill="#718078" font-size="9">${escapeText(label)}</text>`;
  }).join("");
  element.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeText(options.label || "Bar chart")}"><line x1="${left}" y1="${top + chartHeight}" x2="${width - 10}" y2="${top + chartHeight}" stroke="#e4e9e5"/>${bars}</svg>`;
}

function tableMarkup(headers, rows, emptyText = "No records found.") {
  if (!rows.length) return `<div class="empty">${escapeText(emptyText)}</div>`;
  return `<table><thead><tr>${headers.map(header => `<th>${escapeText(header)}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table>`;
}

function renderPager(element, page, pageCount, loadPage) {
  element.replaceChildren();
  if (pageCount <= 1) return;
  const previous = document.createElement("button");
  previous.className = "btn btn-outline";
  previous.textContent = "Previous";
  previous.disabled = page <= 1;
  previous.addEventListener("click", () => loadPage(page - 1));
  const label = document.createElement("span");
  label.textContent = `Page ${page} of ${pageCount}`;
  const next = document.createElement("button");
  next.className = "btn btn-outline";
  next.textContent = "Next";
  next.disabled = page >= pageCount;
  next.addEventListener("click", () => loadPage(page + 1));
  element.append(previous, label, next);
}

function renderAnalytics(data) {
  analytics = data;
  const totals = data.summary;
  document.getElementById("metrics").innerHTML = [
    metricCard("Registered students", totals.registeredUsers),
    metricCard("Books listed", totals.totalBooks),
    metricCard("Completed exchanges", totals.completedExchanges),
    metricCard("Pending requests", totals.pendingExchanges),
    metricCard("Available books", totals.availableBooks),
    metricCard("Unavailable books", totals.unavailableBooks),
    metricCard("Exchange requests", totals.totalExchanges)
  ].join("");
  drawBarChart(document.getElementById("registrationsChart"), monthSeries(data.monthly.registrations, data.from, data.to), {
    monthLabels: true, label: "Monthly student registrations"
  });
  drawBarChart(document.getElementById("listingsChart"), monthSeries(data.monthly.listings, data.from, data.to), {
    monthLabels: true, color: "#b8784e", label: "Monthly book listings"
  });
  drawBarChart(document.getElementById("exchangesChart"), monthSeries(data.monthly.exchanges, data.from, data.to), {
    monthLabels: true, color: "#6d79a2", label: "Monthly exchange requests"
  });
  drawBarChart(document.getElementById("categoriesChart"), data.categories.map(item => ({
    label: item.category, value: item.books
  })), { color: "#6f8b67", label: "Books by category" });

  document.getElementById("recentUsers").innerHTML = tableMarkup(
    ["Student", "Email", "Joined"],
    data.recentUsers.map(item => `<tr><td>${escapeText(item.name)}</td><td>${escapeText(item.email)}</td><td>${escapeText(dateText(item.createdAt))}</td></tr>`)
  );
  document.getElementById("recentBooks").innerHTML = tableMarkup(
    ["Book", "Owner", "Added"],
    data.recentBooks.map(item => `<tr><td>${escapeText(item.title)}<br><span class="muted">${escapeText(item.author)}</span></td><td>${escapeText(item.ownerName)}</td><td>${escapeText(dateText(item.createdAt))}</td></tr>`)
  );
  document.getElementById("mostRequested").innerHTML = tableMarkup(
    ["Book", "Requests"],
    data.mostRequested.map(item => `<tr><td>${escapeText(item.title)}</td><td>${Number(item.requests).toLocaleString()}</td></tr>`)
  );
}

async function loadAnalytics() {
  clearMessage(appMessage);
  const params = new URLSearchParams({
    from: document.getElementById("dateFrom").value,
    to: document.getElementById("dateTo").value
  });
  const data = await adminApi(`/api/admin/analytics?${params}`);
  renderAnalytics(data);
}

async function loadUsers() {
  const params = new URLSearchParams({
    q: document.getElementById("userSearch").value.trim(),
    status: document.getElementById("userStatus").value,
    page: String(userPage)
  });
  const data = await adminApi(`/api/admin/users?${params}`);
  const rows = data.users.map(item => `<tr>
    <td>${escapeText(item.name)}</td><td>${escapeText(item.email)}</td>
    <td><span class="badge ${item.status === "suspended" ? "suspended" : ""}">${escapeText(item.status)}</span></td>
    <td>${Number(item.listedBooks)}</td><td>${Number(item.exchanges)}</td><td>${escapeText(dateText(item.createdAt))}</td>
    <td><div class="row-actions"><button class="btn btn-outline" data-user-details="${item.id}" type="button">Details</button>
    <button class="btn ${item.status === "active" ? "btn-danger" : "btn-soft"}" data-user-status="${item.id}" data-next-status="${item.status === "active" ? "suspended" : "active"}" type="button">${item.status === "active" ? "Suspend" : "Reactivate"}</button></div></td>
  </tr>`);
  document.getElementById("usersTable").innerHTML = tableMarkup(
    ["Name", "Email", "Status", "Books", "Exchanges", "Joined", "Actions"], rows, "No matching students."
  );
  renderPager(document.getElementById("usersPager"), data.page, data.pageCount, page => {
    userPage = page;
    loadUsers().catch(error => showMessage(appMessage, error.message));
  });
}

async function loadBooks() {
  const params = new URLSearchParams({
    q: document.getElementById("bookSearch").value.trim(),
    page: String(bookPage)
  });
  const data = await adminApi(`/api/admin/books?${params}`);
  const rows = data.books.map(item => `<tr>
    <td>${escapeText(item.title)}<br><span class="muted">${escapeText(item.author)}</span></td>
    <td>${escapeText(item.ownerName)}</td><td>${escapeText(item.category)}</td>
    <td>${escapeText(item.availability)}</td><td>${escapeText(dateText(item.createdAt))}</td>
    <td><button class="btn btn-danger" data-remove-book="${item.id}" type="button">Remove</button></td>
  </tr>`);
  document.getElementById("booksTable").innerHTML = tableMarkup(
    ["Listing", "Owner", "Category", "Availability", "Added", "Action"], rows, "No matching listings."
  );
  renderPager(document.getElementById("booksPager"), data.page, data.pageCount, page => {
    bookPage = page;
    loadBooks().catch(error => showMessage(appMessage, error.message));
  });
}

async function loadReports() {
  const params = new URLSearchParams({
    status: document.getElementById("reportStatus").value,
    page: String(reportPage)
  });
  const data = await adminApi(`/api/admin/reports?${params}`);
  const rows = data.reports.map(item => `<tr>
    <td>${escapeText(item.bookTitle)}${item.bookId ? `<br><span class="muted">${escapeText(item.author || "")}</span>` : `<br><span class="muted">Listing removed</span>`}</td>
    <td>${escapeText(item.reporterName)}</td><td>${escapeText(item.reason)}</td>
    <td>${escapeText(item.details || "—")}</td><td><span class="badge ${item.status === "Open" ? "open" : ""}">${escapeText(item.status)}</span></td>
    <td>${escapeText(dateText(item.createdAt))}</td>
    <td>${item.status === "Open" ? `<div class="row-actions"><button class="btn btn-soft" data-report-status="${item.id}" data-next-status="Reviewed" type="button">Review</button>${item.bookId ? `<button class="btn btn-danger" data-remove-book="${item.bookId}" type="button">Remove listing</button>` : ""}<button class="btn btn-outline" data-report-status="${item.id}" data-next-status="Dismissed" type="button">Dismiss</button></div>` : `<button class="btn btn-outline" data-report-status="${item.id}" data-next-status="Open" type="button">Reopen</button>`}</td>
  </tr>`);
  document.getElementById("reportsTable").innerHTML = tableMarkup(
    ["Listing", "Reporter", "Reason", "Details", "Status", "Reported", "Actions"], rows, "No reports for this status."
  );
  renderPager(document.getElementById("reportsPager"), data.page, data.pageCount, page => {
    reportPage = page;
    loadReports().catch(error => showMessage(appMessage, error.message));
  });
}

async function showUserDetails(userId) {
  const data = await adminApi(`/api/admin/users/${userId}`);
  document.getElementById("userDialogTitle").textContent = data.user.name;
  const books = data.books.map(book => `<li>${escapeText(book.title)} · ${escapeText(book.availability)}</li>`).join("") || "<li>None</li>";
  const exchanges = data.exchanges.map(exchange => `<li>${escapeText(exchange.title)} · ${escapeText(exchange.status)}</li>`).join("") || "<li>None</li>";
  document.getElementById("userDialogBody").innerHTML = `
    <div class="detail-list">
      <div><span class="muted">Email</span><strong>${escapeText(data.user.email)}</strong></div>
      <div><span class="muted">Status</span><strong>${escapeText(data.user.status)}</strong></div>
      <div><span class="muted">Role</span><strong>${escapeText(data.user.role)}</strong></div>
      <div><span class="muted">Joined</span><strong>${escapeText(dateText(data.user.createdAt))}</strong></div>
    </div>
    <h3>Recent listings</h3><ul class="small-list">${books}</ul>
    <h3>Recent exchanges</h3><ul class="small-list">${exchanges}</ul>`;
  document.getElementById("userDialog").showModal();
}

async function performAction(action) {
  try {
    clearMessage(appMessage);
    await action();
  } catch (error) {
    showMessage(appMessage, error.message);
  }
}

function activatePane(name) {
  document.querySelectorAll(".tab").forEach(tab => tab.setAttribute("aria-selected", String(tab.dataset.pane === name)));
  document.querySelectorAll(".pane").forEach(pane => pane.classList.toggle("active", pane.id === `pane-${name}`));
  if (name === "users") loadUsers().catch(error => showMessage(appMessage, error.message));
  if (name === "books") loadBooks().catch(error => showMessage(appMessage, error.message));
  if (name === "reports") loadReports().catch(error => showMessage(appMessage, error.message));
}

function initializeDates() {
  const to = new Date();
  const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth() - 11, 1));
  document.getElementById("dateFrom").value = from.toISOString().slice(0, 10);
  document.getElementById("dateTo").value = to.toISOString().slice(0, 10);
}

document.getElementById("adminLoginForm").addEventListener("submit", async event => {
  event.preventDefault();
  clearMessage(loginMessage);
  const email = document.getElementById("adminEmail").value.trim();
  const password = document.getElementById("adminPassword").value;
  try {
    const result = await adminApi("/api/admin/login", { method: "POST", body: { email, password } });
    document.getElementById("adminPassword").value = "";
    showAdmin(result.user);
  } catch (error) {
    showMessage(loginMessage, error.message);
  }
});

document.querySelectorAll(".tab").forEach(tab => tab.addEventListener("click", () => activatePane(tab.dataset.pane)));
document.getElementById("applyRange").addEventListener("click", () => {
  const from = document.getElementById("dateFrom").value;
  const to = document.getElementById("dateTo").value;
  if (!from || !to || from > to) return showMessage(appMessage, "Choose a valid date range.");
  loadAnalytics().catch(error => showMessage(appMessage, error.message));
});
document.getElementById("userSearch").addEventListener("input", () => {
  userPage = 1;
  loadUsers().catch(error => showMessage(appMessage, error.message));
});
document.getElementById("userStatus").addEventListener("change", () => {
  userPage = 1;
  loadUsers().catch(error => showMessage(appMessage, error.message));
});
document.getElementById("bookSearch").addEventListener("input", () => {
  bookPage = 1;
  loadBooks().catch(error => showMessage(appMessage, error.message));
});
document.getElementById("reportStatus").addEventListener("change", () => {
  reportPage = 1;
  loadReports().catch(error => showMessage(appMessage, error.message));
});
document.getElementById("closeDialog").addEventListener("click", () => document.getElementById("userDialog").close());

document.addEventListener("click", event => {
  const detailButton = event.target.closest("[data-user-details]");
  const statusButton = event.target.closest("[data-user-status]");
  const removeButton = event.target.closest("[data-remove-book]");
  const reportButton = event.target.closest("[data-report-status]");
  if (detailButton) {
    performAction(() => showUserDetails(detailButton.dataset.userDetails));
  } else if (statusButton) {
    const id = statusButton.dataset.userStatus;
    const status = statusButton.dataset.nextStatus;
    const action = status === "suspended" ? "Suspend this student account?" : "Reactivate this student account?";
    if (window.confirm(action)) performAction(async () => {
      await adminApi(`/api/admin/users/${id}`, { method: "PATCH", body: { status } });
      await loadUsers();
    });
  } else if (removeButton) {
    const id = removeButton.dataset.removeBook;
    if (window.confirm("Remove this book listing? Pending requests will be cancelled.")) performAction(async () => {
      await adminApi(`/api/admin/books/${id}`, { method: "DELETE" });
      await Promise.all([loadBooks(), loadReports()]);
      showMessage(appMessage, "Listing removed.", "success");
    });
  } else if (reportButton) {
    const id = reportButton.dataset.reportStatus;
    const status = reportButton.dataset.nextStatus;
    performAction(async () => {
      await adminApi(`/api/admin/reports/${id}`, { method: "PATCH", body: { status } });
      await loadReports();
      showMessage(appMessage, "Report updated.", "success");
    });
  }
});

document.getElementById("exportCsv").addEventListener("click", async () => {
  try {
    const params = new URLSearchParams({
      from: document.getElementById("dateFrom").value,
      to: document.getElementById("dateTo").value
    });
    const response = await fetch(`/api/admin/analytics.csv?${params}`, { credentials: "same-origin" });
    if (!response.ok) {
      const data = await response.json();
      throw new Error(data.error || "Report export failed.");
    }
    const blob = await response.blob();
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "bookbridge-analytics.csv";
    link.click();
    URL.revokeObjectURL(link.href);
  } catch (error) {
    showMessage(appMessage, error.message);
  }
});

document.getElementById("logoutButton").addEventListener("click", async () => {
  try {
    await adminApi("/api/logout", { method: "POST" });
    currentAdmin = null;
    adminApp.hidden = true;
    document.getElementById("adminTopActions").hidden = true;
    loginPane.hidden = false;
  } catch (error) {
    showMessage(appMessage, error.message);
  }
});

initializeDates();
adminApi("/api/me")
  .then(me => {
    const demoButton = document.getElementById("fillDemoAdmin");
    if (demoButton && me.devMode) {
      demoButton.hidden = false;
      demoButton.addEventListener("click", () => {
        document.getElementById("adminEmail").value = "admin@bookbridge.local";
        document.getElementById("adminPassword").value = "AdminPass@2026";
      });
    }
  })
  .catch(() => {});
adminApi("/api/admin/me")
  .then(result => showAdmin(result.user))
  .catch(error => {
    if (!/administrator|sign in/i.test(error.message)) showMessage(loginMessage, error.message);
  });
