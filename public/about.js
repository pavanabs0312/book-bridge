"use strict";

const flows = {
  exchange: [
    {
      title: "Discover Books",
      short: "Search titles, authors, ISBNs, or categories.",
      detail: "1. Discover Books — Browse the Public Digital Library and community shelves by title, author, ISBN, category, or availability."
    },
    {
      title: "Select a Book",
      short: "Check condition notes, reviews & owner status.",
      detail: "2. Select a Book — Open a listing's details modal to inspect its description, cover photo, ISBN, star ratings, and community reviews."
    },
    {
      title: "Request to Borrow",
      short: "Send an exchange or borrow request.",
      detail: "3. Request to Borrow — Click 'Request this copy' (or post a Wanted-book request if no copy is listed yet). The owner receives an instant notification."
    },
    {
      title: "Owner Approval",
      short: "Owner accepts or declines from Exchange Centre.",
      detail: "4. Owner Approval — The book owner reviews the request and approves it, automatically locking the copy from duplicate requests."
    },
    {
      title: "Book Exchange",
      short: "Coordinate hand-over via private chat.",
      detail: "5. Book Exchange — Acceptance unlocks a participant-only Messages conversation so both readers can arrange a safe campus hand-over without exposing personal emails or phone numbers."
    },
    {
      title: "Return Confirmation",
      short: "Mark exchange complete & update availability.",
      detail: "6. Return Confirmation — Either participant marks the exchange Complete, updating dashboard totals, and the owner can mark the book Available again after return."
    }
  ],
  digital: [
    {
      title: "Search Catalog or ISBN",
      short: "Query Open Library & open resources.",
      detail: "1. Search Catalog or ISBN — Enter a title, subject, or ISBN-10/13 to search worldwide bibliographic records and community copies simultaneously."
    },
    {
      title: "Explore Categories & Metadata",
      short: "Filter across 6 academic & general categories.",
      detail: "2. Explore Categories & Metadata — Filter by Programming, Science, Literature, Education, Engineering, or Other, and sort by relevance or recency."
    },
    {
      title: "Access Authorized Materials",
      short: "View lawful metadata, public-domain & OER sources.",
      detail: "3. Access Authorized Materials — Discover public-domain books, Open Educational Resources (OER), and institutional library links while respecting copyright."
    },
    {
      title: "Save or Request Physical Copy",
      short: "Wishlist titles or alert the community.",
      detail: "4. Save or Request Physical Copy — Save titles to My Wishlist, read community reviews, or post a Wanted-book alert when a physical copy is needed."
    }
  ]
};

const faqs = [
  {
    q: "1. Why BookBridge when public libraries already exist?",
    a: "Traditional public and college libraries hold permanent collections, but high-demand semester textbooks are often limited in number or unavailable after library hours. BookBridge complements them by unlocking peer-owned books already sitting unused on students' shelves alongside 24/7 digital discovery."
  },
  {
    q: "2. How is BookBridge different from traditional libraries?",
    a: "Traditional libraries lend centrally owned stock from a physical desk. BookBridge combines an online catalog with a peer-to-peer physical exchange network, wanted-book notifications, participant-only messaging, and personalized recommendations."
  },
  {
    q: "3. Is BookBridge free?",
    a: "Yes. Basic book discovery, browsing authorized open digital materials, listing books, and peer-to-peer community book exchanges are completely free with no mandatory platform fees."
  },
  {
    q: "4. How can I lend and borrow books?",
    a: "Create and verify your account, then use 'Add Book' to list physical books you want to lend or exchange. To borrow, find an available copy in the Public Library, click 'Request this copy', wait for owner approval, and coordinate hand-over in Messages."
  },
  {
    q: "5. How does the platform maintain itself?",
    a: "Platform hosting, database operations, and moderation can be sustained through college and institutional partnerships, institutional subscriptions, educational sponsorships, optional premium organizer tools, and optional delivery add-ons—without charging students for core sharing."
  },
  {
    q: "6. How do you prevent book damage or loss?",
    a: "BookBridge requires verified member accounts, encourages clear condition descriptions and cover photos before lending, records every exchange state (Pending, Accepted, Completed) on the server, and supports listing reports plus administrator moderation at /admin."
  },
  {
    q: "7. Where do digital books come from?",
    a: "Digital book metadata and reading resources come from copyright-compliant sources: public-domain works, Open Educational Resources (OER), college institutional partnerships, and authorized digital content providers such as the Open Library API."
  },
  {
    q: "8. Can colleges partner with BookBridge?",
    a: "Yes. Colleges, academic departments, and community libraries can use the Institutional Partnerships enquiry form on this page to explore campus deployments, reading-list sharing, and administrative analytics."
  },
  {
    q: "9. How will BookBridge generate revenue?",
    a: "Revenue comes from B2B/institutional channels—college partnerships, institutional subscriptions, educational sponsorships, optional premium analytics/tools, and optional courier services—while keeping core reading and community exchange free."
  },
  {
    q: "10. What makes BookBridge unique?",
    a: "BookBridge unites three capabilities in one lightweight platform: a Public Digital Library, a privacy-preserving Physical Book Exchange with wanted-book matching and gated chat, and a sustainable, zero-waste student learning ecosystem."
  }
];

let activeFlow = "exchange";
let activeStep = 0;

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[ch]);
}

function renderFlow() {
  const steps = flows[activeFlow];
  if (activeStep >= steps.length) activeStep = 0;
  const timeline = document.getElementById("flowTimeline");
  timeline.className = activeFlow === "digital" ? "timeline digital-flow" : "timeline";
  timeline.innerHTML = steps.map((step, index) => `
    <button class="step-btn ${index === activeStep ? "active" : ""}" type="button" data-step-index="${index}">
      <span class="step-num">${index + 1}</span>
      <strong>${escapeHTML(step.title)}</strong>
      <span>${escapeHTML(step.short)}</span>
    </button>
  `).join("");
  const current = steps[activeStep];
  document.getElementById("flowDetailTitle").textContent = `${activeStep + 1}. ${current.title}`;
  document.getElementById("flowDetailText").textContent = current.detail;
  document.getElementById("prevStepBtn").disabled = activeStep === 0;
  document.getElementById("nextStepBtn").disabled = activeStep === steps.length - 1;
}

function renderFaqs() {
  const list = document.getElementById("faqList");
  list.innerHTML = faqs.map((item, index) => `
    <article class="faq-item">
      <button class="faq-trigger" type="button" aria-expanded="${index === 0 ? "true" : "false"}" data-faq-index="${index}">
        <span>${escapeHTML(item.q)}</span>
        <span class="faq-icon" aria-hidden="true">+</span>
      </button>
      <div class="faq-panel" ${index === 0 ? "" : "hidden"}>${escapeHTML(item.a)}</div>
    </article>
  `).join("");
}

async function initAuthAndStats() {
  const accountBtn = document.getElementById("accountBtn");
  try {
    const meResp = await fetch("/api/me", { credentials: "same-origin" });
    if (meResp.ok) {
      const me = await meResp.json();
      if (me.user && me.user.name) {
        accountBtn.textContent = `Hi, ${me.user.name.split(/\s+/)[0]}`;
        accountBtn.title = "Sign out of BookBridge";
        accountBtn.onclick = async () => {
          await fetch("/api/logout", { method: "POST", credentials: "same-origin" });
          accountBtn.textContent = "Login";
          accountBtn.onclick = () => { location.href = "/?login=1"; };
        };
      } else {
        accountBtn.textContent = "Login";
        accountBtn.onclick = () => { location.href = "/?login=1"; };
      }
    } else {
      accountBtn.onclick = () => { location.href = "/?login=1"; };
    }
  } catch {
    accountBtn.onclick = () => { location.href = "/?login=1"; };
  }

  try {
    const statsResp = await fetch("/api/stats", { credentials: "same-origin" });
    if (!statsResp.ok) return;
    const stats = await statsResp.json();
    const books = Number(stats.books || 0);
    const requests = Number(stats.requests || 0);
    const members = Number(stats.members || 0);
    const completed = Number(stats.completed || 0);
    if (books > 0 || requests > 0 || members > 0 || completed > 0) {
      document.getElementById("impactBooks").textContent = books.toLocaleString();
      document.getElementById("impactRequests").textContent = requests.toLocaleString();
      document.getElementById("impactMembers").textContent = members.toLocaleString();
      document.getElementById("impactCompleted").textContent = completed.toLocaleString();
      document.getElementById("impactDashboard").hidden = false;
    }
  } catch {
    // Keep impact dashboard hidden if live data is unavailable
  }
}

document.getElementById("menuBtn").addEventListener("click", () => {
  const nav = document.getElementById("navLinks");
  const opened = nav.classList.toggle("open");
  document.getElementById("menuBtn").setAttribute("aria-expanded", String(opened));
});

document.querySelectorAll("#navLinks a").forEach(link => {
  link.addEventListener("click", () => {
    document.getElementById("navLinks").classList.remove("open");
    document.getElementById("menuBtn").setAttribute("aria-expanded", "false");
  });
});

document.querySelectorAll(".flow-tab").forEach(tab => {
  tab.addEventListener("click", () => {
    activeFlow = tab.dataset.flow;
    activeStep = 0;
    document.querySelectorAll(".flow-tab").forEach(item => {
      const isSelected = item === tab;
      item.classList.toggle("active", isSelected);
      item.setAttribute("aria-selected", String(isSelected));
    });
    renderFlow();
  });
});

document.getElementById("flowTimeline").addEventListener("click", event => {
  const btn = event.target instanceof Element ? event.target.closest("[data-step-index]") : null;
  if (!btn) return;
  activeStep = Number(btn.dataset.stepIndex);
  renderFlow();
});

document.getElementById("prevStepBtn").addEventListener("click", () => {
  if (activeStep > 0) {
    activeStep -= 1;
    renderFlow();
  }
});

document.getElementById("nextStepBtn").addEventListener("click", () => {
  if (activeStep < flows[activeFlow].length - 1) {
    activeStep += 1;
    renderFlow();
  }
});

document.getElementById("faqList").addEventListener("click", event => {
  const trigger = event.target instanceof Element ? event.target.closest("[data-faq-index]") : null;
  if (!trigger) return;
  const expanded = trigger.getAttribute("aria-expanded") === "true";
  trigger.setAttribute("aria-expanded", String(!expanded));
  const panel = trigger.nextElementSibling;
  if (panel) panel.hidden = expanded;
});

document.getElementById("partnershipForm").addEventListener("submit", async event => {
  event.preventDefault();
  const statusBox = document.getElementById("partnershipStatus");
  const submitBtn = document.getElementById("partnershipSubmit");
  statusBox.hidden = true;
  submitBtn.disabled = true;
  try {
    const response = await fetch("/api/partnerships", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        institutionName: document.getElementById("partnerInstitution").value.trim(),
        contactName: document.getElementById("partnerContact").value.trim(),
        email: document.getElementById("partnerEmail").value.trim(),
        institutionType: document.getElementById("partnerType").value,
        message: document.getElementById("partnerMessage").value.trim()
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Could not submit your partnership enquiry.");
    event.currentTarget.reset();
    statusBox.textContent = "Thank you! Your partnership enquiry has been recorded by the BookBridge team.";
    statusBox.classList.remove("error");
    statusBox.hidden = false;
  } catch (error) {
    statusBox.textContent = error.message;
    statusBox.classList.add("error");
    statusBox.hidden = false;
  } finally {
    submitBtn.disabled = false;
  }
});

renderFlow();
renderFaqs();
initAuthAndStats();
