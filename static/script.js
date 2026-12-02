let recognition = null;
let autoSendTimer = null;
let isLiveVoiceActive = false;
let selectedFiles = [];
let currentUser = null;
let conversationHistory = [];
let chatHistoryListArray = [];
let activeSessionId = null;

let liveSocket = null;
let liveSocketPingTimer = null;
let liveSocketRetryCount = 0;
let liveResponseTimer = null;
let silenceTimer = null;
let isUserSpeaking = false;
let isRecognitionRunning = false;
let isLiveThinking = false;        // the user has spoken and the AI answer is on its way - the mic must stay OFF meanwhile
let liveRecSession = 0;            // id of the current recognition instance; events of older instances are ignored
let liveRecFailures = 0;           // consecutive recognition errors (drives the restart back-off)
let liveConversation = [];         // short memory of the current live call (used by the HTTP fallback)
let liveAudioEl = null;            // the <audio> that is playing right now
let liveSpeakToken = 0;            // a newer speakText() call (or closing Live mode) cancels the older one
let liveSocketEverOpened = false;
let previewAudioEl = null;
const LIVE_SILENCE_MS = 1300;      // how long the user may pause before the sentence is sent

let audioCtx = null;
let analyser = null;
let micStream = null;
let animFrameId = null;

let scene, camera, renderer, sphereMesh, particleDustSystem;
let isAiSpeaking = false;
let waveTime = 0;
let originalPositions = null;

let allSystemUsers = [];
let selectedRecipientEmail = "all";

const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;

// =========================================================================
// SAFE HTML HELPERS
// Anything a user, the AI or the database can influence must be escaped before it reaches innerHTML,
// otherwise a crafted name / message becomes a stored-XSS attack on the Creator's admin panel.
// =========================================================================
function escapeHtml(value) {
    return String(value === undefined || value === null ? "" : value)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

let messageIdCounter = 0;
const CREATOR_EMAIL_FALLBACK = "chamathmanujaya76@gmail.com";
function isCreatorUser() {
    if (!currentUser) return false;
    // the server decides (it follows the CREATOR_EMAIL secret); the e-mail comparison is only used for older saved logins
    if (typeof currentUser.is_creator === "boolean") return currentUser.is_creator;
    return String(currentUser.email || "").toLowerCase() === CREATOR_EMAIL_FALLBACK;
}

function nextMessageId() {
    // Date.now() alone is not unique (two bubbles created in the same millisecond got the same id,
    // so the AI reply could overwrite the user's own bubble)
    messageIdCounter += 1;
    return "msg-" + Date.now() + "-" + messageIdCounter;
}

document.addEventListener("DOMContentLoaded", () => {
    checkUserAuth();
    loadSavedHistory();
    if ('speechSynthesis' in window) {
        window.speechSynthesis.onvoiceschanged = () => {
            window.speechSynthesis.getVoices();
        };
    }
});

function checkUserAuth() {
    const savedUser = localStorage.getItem("nexuz_user_data");
    const authModal = document.getElementById("authModal");

    currentUser = null;
    if (savedUser) {
        try {
            currentUser = JSON.parse(savedUser);
        } catch (e) {
            // corrupted saved login - start clean instead of a blank page
            localStorage.removeItem("nexuz_user_data");
        }
    }

    if (currentUser) {
        if (authModal) authModal.style.display = "none";
        updateSidebarUserDisplay();
        checkUnreadNotifications();
    } else {
        if (authModal) authModal.style.display = "flex";
    }
}

async function checkUnreadNotifications() {
    if (!currentUser || !currentUser.email) return;
    try {
        const res = await fetch(`/api/messages/${encodeURIComponent(currentUser.email)}`);
        const data = await res.json();
        const redDot = document.getElementById("settingsRedDot");
        const tabDot = document.getElementById("tabUnreadDot");

        if (data.success && data.unread_exists) {
            if (redDot) redDot.style.display = "block";
            if (tabDot) tabDot.style.display = "block";
        } else {
            if (redDot) redDot.style.display = "none";
            if (tabDot) tabDot.style.display = "none";
        }
    } catch (e) {
        console.error("Error checking notifications:", e);
    }
}

function updateSidebarUserDisplay() {
    if (!currentUser) return;

    const userDisplayElem = document.getElementById("userNameDisplay");
    const creatorBadgeElem = document.getElementById("creatorBadge");
    const settingsCreatorBadgeElem = document.getElementById("settingsCreatorBadge");
    const creatorControlTabBtn = document.getElementById("creatorControlTabBtn");
    const userAvatarImg = document.getElementById("userAvatarImg");
    const defaultUserIcon = document.getElementById("defaultUserIcon");
    const settingsGreeting = document.getElementById("settingsGreeting");

    const fullName = currentUser.full_name || `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim() || currentUser.first_name || "Account User";

    if (userDisplayElem) {
        userDisplayElem.innerText = fullName;
    }

    if (settingsGreeting) {
        settingsGreeting.innerText = `Hi, ${currentUser.first_name || 'User'}!`;
    }

    const isCreator = isCreatorUser();

    if (isCreator) {
        if (creatorBadgeElem) creatorBadgeElem.style.display = "inline-flex";
        if (settingsCreatorBadgeElem) settingsCreatorBadgeElem.style.display = "inline-flex";
        if (creatorControlTabBtn) creatorControlTabBtn.style.display = "flex";
    } else {
        if (creatorBadgeElem) creatorBadgeElem.style.display = "none";
        if (settingsCreatorBadgeElem) settingsCreatorBadgeElem.style.display = "none";
        if (creatorControlTabBtn) creatorControlTabBtn.style.display = "none";
    }

    if (currentUser.profile_pic && userAvatarImg) {
        userAvatarImg.src = currentUser.profile_pic;
        userAvatarImg.style.display = "block";
        if (defaultUserIcon) defaultUserIcon.style.display = "none";
    } else if (userAvatarImg && defaultUserIcon) {
        userAvatarImg.style.display = "none";
        defaultUserIcon.style.display = "block";
    }
}

async function loadMessagesAndUsersTab() {
    if (!currentUser || !currentUser.email) return;
    const isCreator = isCreatorUser();
    const container = document.getElementById("messagesFeedbackContainer");
    if (!container) return;

    container.innerHTML = `<div style="text-align:center; color:#888; padding:20px;">Loading messages...</div>`;

    try {
        const msgRes = await fetch(`/api/messages/${encodeURIComponent(currentUser.email)}`);
        const msgData = await msgRes.json();
        const messages = msgData.messages || [];

        await fetch("/api/messages/mark_read", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: currentUser.email })
        });
        checkUnreadNotifications();

        if (isCreator) {
            const usersRes = await fetch("/api/users/list");
            const usersData = await usersRes.json();
            allSystemUsers = usersData.users || [];

            let html = `
                <div style="display: flex; flex-direction: column; gap: 12px;">
                    <h3 style="color: #FFD700; font-size: 15px;"><i class="fa-solid fa-comments"></i> Creator Broadcast & Direct Messaging Box</h3>
                    <p style="font-size: 12px; color: #aaa;">සියලුම පරිශීලකයින්ට (All) හෝ විශේෂිත පරිශීලකයෙකුට පණිවිඩ යවන්න සහ ලැබුණු ප්‍රතිපෝෂණ බලන්න.</p>
                    
                    <div style="background: #0b0516; border: 1px solid #7B00FF; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 10px;">
                        <div style="display: flex; justify-content: space-between; align-items: center;">
                            <span style="font-size: 12px; color: #a855f7; font-weight: 700;">Recipient: <span id="selectedRecipientDisplay" style="color: #00ff88;">All Users (Broadcast)</span></span>
                            <button onclick="selectRecipient('all', 'All Users (Broadcast)')" style="background: #120826; border: 1px solid #7B00FF; color: #fff; padding: 4px 10px; border-radius: 6px; font-size: 11px; cursor: pointer;">Select All</button>
                        </div>

                        <input type="text" id="userSearchInput" placeholder="Search user by name..." oninput="filterUserAccountList()" style="width: 100%; background: #000; border: 1px solid rgba(123,0,255,0.4); border-radius: 8px; padding: 8px 12px; color: #fff; font-size: 12px; outline: none;">

                        <div id="usersAccountListContainer" style="max-height: 110px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; background: #000; padding: 8px; border-radius: 8px; border: 1px solid rgba(123,0,255,0.2);">
                            ${renderUserAccountListItems(allSystemUsers)}
                        </div>

                        <textarea id="creatorMessageContent" placeholder="Type your message here..." style="width: 100%; height: 70px; background: #000; border: 1px solid #7B00FF; border-radius: 8px; padding: 8px; color: #fff; font-size: 12px; outline: none; resize: none;"></textarea>
                        
                        <button onclick="sendCreatorMessageAction()" style="background: linear-gradient(135deg, #7B00FF 0%, #0044FF 100%); color: #fff; border: none; padding: 8px; border-radius: 8px; font-size: 13px; font-weight: 700; cursor: pointer;">Send Message</button>
                    </div>

                    <h4 style="color: #fff; font-size: 13px; margin-top: 5px;">Inbox / User Feedbacks & Messages</h4>
                    <div style="max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; background: #000; padding: 10px; border-radius: 10px; border: 1px solid rgba(123,0,255,0.3);">
                        ${messages.length === 0 ? '<div style="color: #666; font-size: 12px; text-align: center;">No messages or feedback received yet.</div>' : messages.map(m => `
                            <div style="background: #0b0516; border: 1px solid rgba(123,0,255,0.3); border-radius: 8px; padding: 8px; font-size: 12px;">
                                <div style="display: flex; justify-content: space-between; color: #a855f7; font-weight: 600; margin-bottom: 2px;">
                                    <span>${escapeHtml(m.sender_name || m.sender_email)}</span>
                                    <span style="font-size: 10px; color: #666;">To: ${escapeHtml(m.recipient_email)}</span>
                                </div>
                                <div style="color: #fff;">${escapeHtml(m.content)}</div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
            container.innerHTML = html;
        } else {
            let html = `
                <div style="display: flex; flex-direction: column; gap: 14px;">
                    <h3 style="color: #7B00FF; font-size: 15px;"><i class="fa-solid fa-comments"></i> Messages and Feedback</h3>
                    <p style="font-size: 12px; color: #aaa;">You can send messages or feedback directly to the creator (Chamath Manujaya) here.</p>
                    
                    <div style="background: #0b0516; border: 1px solid #7B00FF; border-radius: 12px; padding: 12px; display: flex; flex-direction: column; gap: 10px;">
                        <textarea id="userFeedbackContent" placeholder="Send a message or feedback to the creator..." style="width: 100%; height: 90px; background: #000; border: 1px solid #7B00FF; border-radius: 8px; padding: 10px; color: #fff; font-size: 13px; outline: none; resize: none;"></textarea>
                        <button onclick="sendUserFeedbackAction()" style="background: linear-gradient(135deg, #7B00FF 0%, #0044FF 100%); color: #fff; border: none; padding: 10px; border-radius: 8px; font-size: 13px; font-weight: 700; cursor: pointer;">Send to Creator</button>
                    </div>

                    <h4 style="color: #fff; font-size: 13px; margin-top: 5px;">Messages from Creator</h4>
                    <div style="max-height: 180px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px; background: #000; padding: 10px; border-radius: 10px; border: 1px solid rgba(123,0,255,0.3);">
                        ${messages.length === 0 ? '<div style="color: #666; font-size: 12px; text-align: center;">No messages from creator.</div>' : messages.map(m => `
                            <div style="background: #0b0516; border: 1px solid rgba(123,0,255,0.3); border-radius: 8px; padding: 8px; font-size: 12px;">
                                <div style="color: #FFD700; font-weight: 600; margin-bottom: 2px;"><i class="fa-solid fa-crown"></i> From Creator</div>
                                <div style="color: #fff;">${escapeHtml(m.content)}</div>
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
            container.innerHTML = html;
        }
    } catch (e) {
        container.innerHTML = `<div style="color: #ff4d4d; font-size: 12px; text-align: center;">Error loading messages.</div>`;
    }
}

function renderUserAccountListItems(users) {
    if (!users || users.length === 0) return '<div style="color:#666; font-size:11px; text-align:center;">No users found</div>';
    return users.map(u => `
        <div data-email="${escapeHtml(u.email)}" data-name="${escapeHtml(u.name)}" onclick="selectRecipient(this.dataset.email, this.dataset.name)" style="padding: 6px 8px; border-radius: 6px; cursor: pointer; display: flex; justify-content: space-between; align-items: center; background: #120826; transition: background 0.2s;" onmouseover="this.style.background='#1f0d3d'" onmouseout="this.style.background='#120826'">
            <span style="color: #fff; font-weight: 600;">${escapeHtml(u.name)}</span>
            <span style="color: #888; font-size: 11px;">${escapeHtml(u.email)}</span>
        </div>
    `).join('');
}

function filterUserAccountList() {
    const query = document.getElementById("userSearchInput").value.toLowerCase();
    const filtered = allSystemUsers.filter(u => String(u.name || "").toLowerCase().includes(query) || String(u.email || "").toLowerCase().includes(query));
    const container = document.getElementById("usersAccountListContainer");
    if (container) {
        container.innerHTML = renderUserAccountListItems(filtered);
    }
}

function selectRecipient(email, name) {
    selectedRecipientEmail = email;
    const display = document.getElementById("selectedRecipientDisplay");
    if (display) {
        display.innerText = name;
        display.style.color = email === 'all' ? '#00ff88' : '#a855f7';
    }
}

async function sendCreatorMessageAction() {
    const content = document.getElementById("creatorMessageContent").value.trim();
    if (!content) {
        alert("කරුණාකර පණිවිඩයක් ටයිප් කරන්න.");
        return;
    }
    const senderName = currentUser.full_name || currentUser.first_name || "Creator";

    try {
        const res = await fetch("/api/messages/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                sender_email: currentUser.email,
                sender_name: senderName,
                recipient_email: selectedRecipientEmail,
                content: content
            })
        });
        const data = await res.json();
        if (data.success) {
            alert("පණිවිඩය සාර්ථකව යවන ලදී!");
            document.getElementById("creatorMessageContent").value = "";
            loadMessagesAndUsersTab();
        } else {
            alert("පණිවිඩය යැවීමට නොහැකි විය.");
        }
    } catch (e) {
        alert("සන්නිවේදන දෝෂයක් සිදුවිය!");
    }
}

async function sendUserFeedbackAction() {
    const content = document.getElementById("userFeedbackContent").value.trim();
    if (!content) {
        alert("Please enter a message or feedback.");
        return;
    }
    const senderName = currentUser.full_name || `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim() || currentUser.first_name || "User";

    try {
        const res = await fetch("/api/messages/send", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                sender_email: currentUser.email,
                sender_name: senderName,
                recipient_email: "chamathmanujaya76@gmail.com",
                content: content
            })
        });
        const data = await res.json();
        if (data.success) {
            alert("Feedback sent successfully to Creator!");
            document.getElementById("userFeedbackContent").value = "";
            loadMessagesAndUsersTab();
        } else {
            alert("Failed to send feedback.");
        }
    } catch (e) {
        alert("Connection error!");
    }
}

async function fetchCreatorMetrics() {
    if (!isCreatorUser()) return;

    try {
        const res = await fetch(`/api/admin/metrics/${encodeURIComponent(currentUser.email)}`);
        const data = await res.json();
        if (data.success && data.metrics) {
            const metrics = data.metrics;
            document.getElementById("statTokenCount").innerText = metrics.token_usage_estimated || 0;
            document.getElementById("statErrorCount").innerText = metrics.errors_log ? metrics.errors_log.length : 0;

            const usageListElem = document.getElementById("apiKeyUsageList");
            if (usageListElem) {
                let html = "";
                for (const [provider, count] of Object.entries(metrics.api_calls_count || {})) {
                    html += `<div style="display: flex; justify-content: space-between; padding: 2px 0;"><span>${escapeHtml(provider)}:</span><strong style="color: #00ff88;">${escapeHtml(count)} calls</strong></div>`;
                }
                usageListElem.innerHTML = html;
            }

            const errorBox = document.getElementById("systemErrorsLogBox");
            if (errorBox && metrics.errors_log) {
                if (metrics.errors_log.length === 0) {
                    errorBox.innerHTML = "No errors logged.";
                } else {
                    let errHtml = "";
                    metrics.errors_log.forEach(err => {
                        errHtml += `[${escapeHtml(err.time)}] (${escapeHtml(err.provider)}): ${escapeHtml(err.error)}<br>`;
                    });
                    errorBox.innerHTML = errHtml;
                }
            }
        }
        loadCreatorKnowledgeBase();
        loadDatabaseInspector();
    } catch (e) {
        console.error("Error fetching creator metrics:", e);
    }
}

async function loadCreatorKnowledgeBase() {
    try {
        const res = await fetch(`/api/admin/knowledge/${encodeURIComponent(currentUser.email)}`);
        const data = await res.json();
        const container = document.getElementById("creatorKnowledgeList");
        if (!container) return;
        if (data.success && Array.isArray(data.items) && data.items.length > 0) {
            container.innerHTML = data.items.map(item => `
                <div style="background: #06030E; border: 1px solid rgba(123,0,255,0.4); border-radius: 8px; padding: 8px; font-size: 12px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
                    <div><span style="color:#a855f7; font-weight:700;">[${escapeHtml(item.category)}]</span> ${escapeHtml(item.content)}</div>
                    <button data-id="${escapeHtml(item.id)}" onclick="deleteCreatorKnowledge(this.dataset.id)" style="background: #ef4444; border: none; color: #fff; padding: 3px 8px; border-radius: 4px; cursor: pointer; font-size: 11px;"><i class="fa-solid fa-trash"></i></button>
                </div>
            `).join('');
        } else {
            container.innerHTML = `<div style="color: #666; font-size: 12px; text-align: center;">No custom Knowledge Base entries found.</div>`;
        }
    } catch (e) {
        console.error("Error loading knowledge base:", e);
    }
}

async function addCreatorKnowledgeItem() {
    const content = document.getElementById("newKnowledgeInput").value.trim();
    const category = document.getElementById("newKnowledgeCategory").value;
    if (!content) return alert("Please enter knowledge content.");

    try {
        const res = await fetch("/api/admin/knowledge/save", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ creator_email: currentUser.email, content: content, category: category })
        });
        const data = await res.json();
        if (data.success) {
            document.getElementById("newKnowledgeInput").value = "";
            loadCreatorKnowledgeBase();
            alert("Knowledge injected successfully!");
        } else {
            alert("Failed to inject knowledge.");
        }
    } catch (e) {
        alert("Connection error.");
    }
}

async function deleteCreatorKnowledge(id) {
    if (!confirm("Are you sure you want to delete this knowledge entry?")) return;
    try {
        await fetch("/api/admin/knowledge/delete", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ creator_email: currentUser.email, id: id })
        });
        loadCreatorKnowledgeBase();
    } catch (e) {
        alert("Error deleting entry.");
    }
}

async function handleCreatorCliKeydown(e) {
    if (e.key === "Enter") {
        const cmd = e.target.value.trim();
        if (!cmd) return;
        const outputBox = document.getElementById("cliOutputBox");
        outputBox.innerHTML += `<br><span style="color: #00ff88;">> ${escapeHtml(cmd)}</span>`;
        e.target.value = "";

        try {
            const res = await fetch("/api/admin/cli", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ creator_email: currentUser.email, command: cmd })
            });
            const data = await res.json();
            outputBox.innerHTML += `<br><span style="color: #fff; white-space: pre-wrap;">${escapeHtml(data.output || data.message || "")}</span>`;
            outputBox.scrollTop = outputBox.scrollHeight;
        } catch (err) {
            outputBox.innerHTML += `<br><span style="color: #ff4d4d;">CLI Execution Error</span>`;
        }
    }
}

async function loadDatabaseInspector() {
    try {
        const res = await fetch(`/api/admin/db/inspect/${encodeURIComponent(currentUser.email)}`);
        const data = await res.json();
        const container = document.getElementById("dbInspectorContainer");
        if (!container) return;
        if (data.success && data.collections) {
            let html = "";
            for (const [collName, docs] of Object.entries(data.collections)) {
                html += `
                    <div style="background: #06030E; border: 1px solid #7B00FF; border-radius: 8px; padding: 10px; margin-bottom: 8px;">
                        <strong style="color: #FFD700; font-size: 13px;"><i class="fa-solid fa-database"></i> Collection: ${escapeHtml(collName)} (${docs.length} docs)</strong>
                        <pre style="font-size: 11px; color: #38bdf8; max-height: 100px; overflow-y: auto; margin-top: 6px;">${escapeHtml(JSON.stringify(docs, null, 2))}</pre>
                    </div>
                `;
            }
            container.innerHTML = html || "No collections found.";
        } else {
            container.innerHTML = "Failed to inspect database.";
        }
    } catch (e) {
        console.error("Error inspecting DB:", e);
    }
}

async function runAutoDebugCheck() {
    if (!isCreatorUser()) return;
    
    const errorBox = document.getElementById("systemErrorsLogBox");
    const errorText = errorBox ? errorBox.innerText : "No errors.";
    
    const debugContainer = document.getElementById("autoDebugResultContainer");
    const debugTextElem = document.getElementById("autoDebugText");
    
    if (debugContainer) debugContainer.style.display = "block";
    if (debugTextElem) debugTextElem.innerText = "AI is analyzing errors and generating debug fix...";

    try {
        const res = await fetch("/api/admin/autodebug", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                creator_email: currentUser.email,
                error_text: errorText
            })
        });
        const data = await res.json();
        if (data.success) {
            if (debugTextElem) debugTextElem.innerText = data.fix;
        } else {
            if (debugTextElem) debugTextElem.innerText = "Auto-debug failed: " + data.message;
        }
    } catch (e) {
        if (debugTextElem) debugTextElem.innerText = "Connection error during auto-debug.";
    }
}

function toggleAuthMode(mode) {
    const regForm = document.getElementById("registerForm");
    const loginForm = document.getElementById("loginForm");
    const subtitle = document.getElementById("authSubtitle");

    if (mode === 'login') {
        regForm.style.display = "none";
        loginForm.style.display = "flex";
        subtitle.innerText = "ඇප් එකට ප්‍රවේශ වීමට Sign In වන්න";
    } else {
        loginForm.style.display = "none";
        regForm.style.display = "flex";
        subtitle.innerText = "ඇප් එක පාවිච්චි කිරීමට ඔබගේ Account එක සාදන්න";
    }
}

async function handleRegister(e) {
    e.preventDefault();

    const firstName = document.getElementById("regFirstName").value.trim();
    const lastName = document.getElementById("regLastName").value.trim();
    const age = document.getElementById("regAge").value.trim();
    const country = document.getElementById("regCountry").value.trim();
    const purpose = document.getElementById("regPurpose").value;
    const email = document.getElementById("regEmail").value.trim();
    const password = document.getElementById("regPassword").value.trim();

    try {
        const res = await fetch("/api/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                first_name: firstName,
                last_name: lastName,
                age: age,
                country: country,
                purpose: purpose,
                email: email,
                password: password
            })
        });

        const data = await res.json();
        if (data.success) {
            localStorage.setItem("nexuz_user_data", JSON.stringify(data.user));
            checkUserAuth();
        } else {
            alert(data.message || "Account එක සෑදීමට නොහැකි විය.");
        }
    } catch (err) {
        alert("සන්නිවේදන දෝෂයක් සිදුවිය!");
    }
}

async function handleLogin(e) {
    e.preventDefault();

    const email = document.getElementById("loginEmail").value.trim();
    const password = document.getElementById("loginPassword").value.trim();

    try {
        const res = await fetch("/api/login", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: email, password: password })
        });

        const data = await res.json();
        if (data.success) {
            localStorage.setItem("nexuz_user_data", JSON.stringify(data.user));
            checkUserAuth();
        } else {
            alert(data.message || "Email එක හෝ Password එක වැරදියි!");
        }
    } catch (err) {
        alert("සන්නිවේදන දෝෂයක් සිදුවිය!");
    }
}

function showLogoutConfirmation() {
    const modal = document.getElementById("logoutConfirmModal");
    if (modal) modal.style.display = "flex";
}

function confirmLogout(isConfirmed) {
    const modal = document.getElementById("logoutConfirmModal");
    if (modal) modal.style.display = "none";

    if (isConfirmed) {
        localStorage.removeItem("nexuz_user_data");
        location.reload();
    }
}

function switchSettingsTab(tabName, btnElem) {
    const tabs = document.querySelectorAll(".tab-content");
    tabs.forEach(tab => {
        tab.style.display = "none";
        tab.classList.remove("active");
    });

    const buttons = document.querySelectorAll(".settings-nav-tabs-vertical .nav-tab-btn");
    buttons.forEach(btn => btn.classList.remove("active"));

    const targetTab = document.getElementById(`tab-${tabName}`);
    if (targetTab) {
        targetTab.style.display = "block";
        targetTab.classList.add("active");
    }

    if (btnElem) {
        btnElem.classList.add("active");
    }
}

function openSettingsModal() {
    const modal = document.getElementById("settingsModal");
    if (!modal) return;

    if (currentUser) {
        document.getElementById("setFirstName").value = currentUser.first_name || "";
        document.getElementById("setLastName").value = currentUser.last_name || "";
        document.getElementById("setAge").value = currentUser.age || "";
        document.getElementById("setCountry").value = currentUser.country || "";
        document.getElementById("setPurpose").value = currentUser.purpose || "";
        document.getElementById("setEmail").value = currentUser.email || "";
        document.getElementById("setPassword").value = "";
        
        const voiceSelect = document.getElementById("voiceSelect");
        if (voiceSelect) {
            voiceSelect.value = currentUser.voice_preference || "male";
        }

        const displayTypeSelect = document.getElementById("displayTypeSelect");
        if (displayTypeSelect) {
            displayTypeSelect.value = currentUser.display_type || "sphere";
        }
        
        const voiceStyleSelect = document.getElementById("voiceStyleSelect");
        if (voiceStyleSelect) {
            voiceStyleSelect.value = currentUser.voice_style || "nova";
        }
        bindVoicePreview();

        const preview = document.getElementById("settingsAvatarPreview");
        const defaultIcon = document.getElementById("settingsDefaultAvatarIcon");
        delete preview.dataset.base64;     // an avatar chosen earlier but never saved must not be uploaded by the next save
        
        if (currentUser.profile_pic) {
            preview.src = currentUser.profile_pic;
            preview.style.display = "block";
            if (defaultIcon) defaultIcon.style.display = "none";
        } else {
            preview.style.display = "none";
            if (defaultIcon) defaultIcon.style.display = "block";
        }
    }
    
    switchSettingsTab('manage-account', document.querySelector('.settings-nav-tabs-vertical .nav-tab-btn'));
    modal.style.display = "flex";
}

function closeSettingsModal() {
    const modal = document.getElementById("settingsModal");
    if (modal) modal.style.display = "none";
}

function resizeImageDataUrl(dataUrl, maxSize, done) {
    // Phone photos are several MB; the server and the database reject big avatars, so shrink to maxSize px first.
    const img = new Image();
    img.onload = () => {
        try {
            const scale = Math.min(1, maxSize / Math.max(img.width, img.height));
            const canvas = document.createElement("canvas");
            canvas.width = Math.max(1, Math.round(img.width * scale));
            canvas.height = Math.max(1, Math.round(img.height * scale));
            canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
            const keepPng = /^data:image\/(png|gif|webp)/i.test(dataUrl);
            done(keepPng ? canvas.toDataURL("image/png") : canvas.toDataURL("image/jpeg", 0.85));
        } catch (e) {
            done(dataUrl);
        }
    };
    img.onerror = () => done(dataUrl);
    img.src = dataUrl;
}

function handleProfilePicUpload(event) {
    const file = event.target.files[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = function (e) {
        resizeImageDataUrl(e.target.result, 256, (base64Pic) => {
            const preview = document.getElementById("settingsAvatarPreview");
            const defaultIcon = document.getElementById("settingsDefaultAvatarIcon");

            preview.src = base64Pic;
            preview.style.display = "block";
            if (defaultIcon) defaultIcon.style.display = "none";

            preview.dataset.base64 = base64Pic;
        });
    };
    reader.readAsDataURL(file);
}

async function saveSettings(e) {
    e.preventDefault();
    if (!currentUser) return;

    const newFirstName = document.getElementById("setFirstName").value.trim() || currentUser.first_name;
    const newLastName = document.getElementById("setLastName").value.trim() || currentUser.last_name;
    const newAge = document.getElementById("setAge").value.trim();
    const newCountry = document.getElementById("setCountry").value.trim() || currentUser.country;
    const newPurpose = document.getElementById("setPurpose").value.trim();
    const newPassword = document.getElementById("setPassword").value.trim();
    const voicePref = document.getElementById("voiceSelect") ? document.getElementById("voiceSelect").value : "male";
    const displayType = document.getElementById("displayTypeSelect") ? document.getElementById("displayTypeSelect").value : "sphere";
    const voiceStyle = document.getElementById("voiceStyleSelect") ? document.getElementById("voiceStyleSelect").value : "nova";
    const preview = document.getElementById("settingsAvatarPreview");
    const newPic = preview.dataset.base64 || currentUser.profile_pic || "";

    try {
        const res = await fetch("/api/update_profile", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                user_id: currentUser.id,
                first_name: newFirstName,
                last_name: newLastName,
                age: newAge,
                country: newCountry,
                purpose: newPurpose,
                password: newPassword,
                voice_preference: voicePref,
                voice_style: voiceStyle,
                display_type: displayType,
                profile_pic: newPic
            })
        });

        const data = await res.json();
        if (data.success) {
            currentUser.first_name = newFirstName;
            currentUser.last_name = newLastName;
            currentUser.full_name = `${newFirstName} ${newLastName}`.trim();
            currentUser.age = newAge;
            currentUser.country = newCountry;
            currentUser.purpose = newPurpose;
            currentUser.voice_preference = voicePref;
            currentUser.voice_style = voiceStyle;
            currentUser.display_type = displayType;
            currentUser.profile_pic = newPic;
            delete preview.dataset.base64;

            localStorage.setItem("nexuz_user_data", JSON.stringify(currentUser));
            updateSidebarUserDisplay();
            closeSettingsModal();
            alert("Settings සාර්ථකව සුරකින ලදී!");
        } else {
            alert(data.message || "Settings සුරැකීමට නොහැකි විය!");
        }
    } catch (err) {
        alert("Settings සුරැකීමට නොහැකි විය!");
    }
}

function toggleSidebar() {
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("sidebarOverlay");
    
    if (window.innerWidth <= 768) {
        sidebar.classList.toggle("mobile-open");
        if (overlay) overlay.classList.toggle("active");
    } else {
        sidebar.classList.toggle("collapsed");
    }
}

function closeMobileSidebar() {
    const sidebar = document.getElementById("sidebar");
    const overlay = document.getElementById("sidebarOverlay");
    if (sidebar) sidebar.classList.remove("mobile-open");
    if (overlay) overlay.classList.remove("active");
}

function startNewChat() {
    const chatContainer = document.getElementById("chatContainer");
    const heroBanner = document.getElementById("heroBanner");
    chatContainer.innerHTML = "";
    if (heroBanner) heroBanner.style.display = "flex";
    selectedFiles = [];
    conversationHistory = [];
    activeSessionId = "sess-" + Date.now();
    renderFilePreviews();
    closeMobileSidebar();
}

function loadSavedHistory() {
    const saved = localStorage.getItem("nexuz_chat_history_list");
    if (saved) {
        try {
            chatHistoryListArray = JSON.parse(saved);
        } catch (e) {
            chatHistoryListArray = [];
        }
    }
    renderSidebarHistory();
}

function saveHistoryToStorage() {
    try {
        localStorage.setItem("nexuz_chat_history_list", JSON.stringify(chatHistoryListArray));
    } catch (e) {
        // storage full: drop the oldest saved chats instead of breaking sendMessage()
        console.warn("Chat history could not be saved:", e);
        if (chatHistoryListArray.length > 1) {
            chatHistoryListArray.pop();
            saveHistoryToStorage();
        }
    }
}

function addHistoryItem(title, sessionId) {
    if (!title) return;
    const id = sessionId || "hist-" + Date.now();
    const existingIndex = chatHistoryListArray.findIndex(item => item.id === id);
    
    if (existingIndex !== -1) return;

    const newItem = {
        id: id,
        title: title.length > 25 ? title.substring(0, 22) + "..." : title,
        messages: [...conversationHistory]
    };
    chatHistoryListArray.unshift(newItem);
    if (chatHistoryListArray.length > 20) chatHistoryListArray.pop();
    saveHistoryToStorage();
    renderSidebarHistory();
}

function loadHistorySession(id) {
    const session = chatHistoryListArray.find(item => item.id === id);
    if (!session) return;

    activeSessionId = session.id;
    conversationHistory = [...(session.messages || [])];

    const chatContainer = document.getElementById("chatContainer");
    const heroBanner = document.getElementById("heroBanner");
    chatContainer.innerHTML = "";
    if (heroBanner) heroBanner.style.display = "none";

    conversationHistory.forEach(msg => {
        const className = msg.role === "user" ? "user-msg" : "bot-msg";
        appendMessage(msg.content, className, [], false);
    });

    renderSidebarHistory();
    closeMobileSidebar();
}

function deleteHistoryItem(id, event) {
    if (event) event.stopPropagation();
    chatHistoryListArray = chatHistoryListArray.filter(item => item.id !== id);
    saveHistoryToStorage();
    renderSidebarHistory();
    if (activeSessionId === id) startNewChat();
}

function renderSidebarHistory() {
    const container = document.getElementById("chatHistoryList");
    if (!container) return;

    container.innerHTML = "";
    if (chatHistoryListArray.length === 0) {
        container.innerHTML = `
            <div class="history-item active" onclick="startNewChat()">
                <i class="fa-regular fa-message"></i>
                <span class="hist-title-text">New Conversation</span>
            </div>
        `;
        return;
    }

    chatHistoryListArray.forEach((item) => {
        const isActive = item.id === activeSessionId;
        const div = document.createElement("div");
        div.className = `history-item ${isActive ? 'active' : ''}`;
        div.dataset.id = item.id;
        div.onclick = () => loadHistorySession(item.id);
        div.innerHTML = `
            <i class="fa-regular fa-message"></i>
            <span class="hist-title-text">${escapeHtml(item.title)}</span>
            <button class="delete-hist-btn" onclick="deleteHistoryItem(this.parentElement.dataset.id, event)" title="Delete History">
                <i class="fa-solid fa-trash-can"></i>
            </button>
        `;
        container.appendChild(div);
    });
}

function handleFileSelect(e) {
    const files = Array.from(e.target.files);
    files.forEach(file => selectedFiles.push(file));
    renderFilePreviews();
    e.target.value = "";
}

function removeFile(index) {
    selectedFiles.splice(index, 1);
    renderFilePreviews();
}

function renderFilePreviews() {
    const container = document.getElementById("filePreviewContainer");
    if (!container) return;
    container.innerHTML = "";

    selectedFiles.forEach((file, index) => {
        const chip = document.createElement("div");
        chip.className = "file-chip";
        
        let iconClass = "fa-file";
        if (file.type.startsWith("image/")) iconClass = "fa-file-image";
        else if (file.type.startsWith("audio/")) iconClass = "fa-file-audio";
        else if (file.type.startsWith("video/")) iconClass = "fa-file-video";
        else if (file.name.endsWith(".pdf")) iconClass = "fa-file-pdf";
        else if (file.name.endsWith(".doc") || file.name.endsWith(".docx")) iconClass = "fa-file-word";
        else if (file.name.endsWith(".xls") || file.name.endsWith(".xlsx")) iconClass = "fa-file-excel";

        chip.innerHTML = `
            <i class="fa-solid ${iconClass}"></i>
            <span>${escapeHtml(file.name.length > 18 ? file.name.substring(0, 15) + "..." : file.name)}</span>
            <button class="remove-file-btn" onclick="removeFile(${index})"><i class="fa-solid fa-xmark"></i></button>
        `;
        container.appendChild(chip);
    });
}

function renderMarkdown(text) {
    if (!text) return "";
    text = String(text);

    // 1) Escape everything that is NOT inside a ``` code fence (fences are escaped separately below),
    //    so AI / web-search / user text can never inject HTML or scripts.
    const fence = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    const escapeMarkup = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    let safeText = "";
    let lastIndex = 0;
    let fenceMatch;
    while ((fenceMatch = fence.exec(text)) !== null) {
        safeText += escapeMarkup(text.slice(lastIndex, fenceMatch.index)) + fenceMatch[0];
        lastIndex = fenceMatch.index + fenceMatch[0].length;
    }
    safeText += escapeMarkup(text.slice(lastIndex));

    let formatted = safeText.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (match, lang, code) => {
        const language = lang.trim() || 'code';
        const escapedCode = code
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;");
        
        const codeId = "code-" + Math.random().toString(36).substring(2, 9);

        return `
            <div class="code-block-container">
                <div class="code-block-header">
                    <span class="code-lang"><i class="fa-solid fa-code"></i> ${language}</span>
                    <button class="copy-code-btn" onclick="copyCodeToClipboard('${codeId}', this)">
                        <i class="fa-regular fa-copy"></i> Copy code
                    </button>
                </div>
                <pre><code id="${codeId}">${escapedCode}</code></pre>
            </div>
        `;
    });

    formatted = formatted.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');
    formatted = formatted.replace(/^### (.*$)/gim, '<h3>$1</h3>');
    formatted = formatted.replace(/^## (.*$)/gim, '<h2>$1</h2>');
    formatted = formatted.replace(/^# (.*$)/gim, '<h1>$1</h1>');
    formatted = formatted.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');

    // 2) Markdown images and links (the system prompt asks the AI to answer with ![title](url) + source link).
    //    Only http(s) URLs are accepted, so javascript: / data: links can never be created.
    formatted = formatted.replace(/!\[([^\]\n]*)\]\((https?:\/\/[^\s)"']+)\)/g,
        (match, alt, url) => `<img class="chat-inline-image" src="${url}" alt="${alt.replace(/"/g, "&quot;")}" loading="lazy" referrerpolicy="no-referrer" style="max-width:100%; border-radius:12px; margin:6px 0; display:block;">`);
    formatted = formatted.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)"']+)\)/g,
        (match, label, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer" style="color:#38bdf8;">${label}</a>`);

    formatted = formatted.replace(/^\* (.*$)/gim, '<li>$1</li>');
    formatted = formatted.replace(/^- (.*$)/gim, '<li>$1</li>');
    formatted = formatted.replace(/(<li>.*<\/li>)/sim, '<ul>$1</ul>');

    // line breaks that are only template whitespace between tags (code block header, list items, headings)
    // must not become <br> gaps - only real line breaks of the text are converted
    formatted = formatted.replace(/>\s*\n\s*</g, '><');
    formatted = formatted.replace(/(<\/(?:h1|h2|h3|ul|div)>)[ \t]*\n/g, '$1');
    formatted = formatted.replace(/\n/g, '<br>');

    return formatted;
}

function copyCodeToClipboard(codeId, buttonElem) {
    const codeElem = document.getElementById(codeId);
    if (!codeElem) return;

    const textToCopy = codeElem.innerText || codeElem.textContent;
    navigator.clipboard.writeText(textToCopy).then(() => {
        const originalHtml = buttonElem.innerHTML;
        buttonElem.innerHTML = `<i class="fa-solid fa-check" style="color: #00ff88;"></i> Copied!`;
        setTimeout(() => { buttonElem.innerHTML = originalHtml; }, 2000);
    });
}

async function sendMessage(presetMessage = null) {
    const input = document.getElementById("userInput");
    const message = presetMessage || input.value.trim();
    const searchToggle = document.getElementById("webSearchToggle").checked;
    const heroBanner = document.getElementById("heroBanner");

    if (!message && selectedFiles.length === 0) return;

    if (heroBanner) heroBanner.style.display = "none";

    if (!activeSessionId) {
        activeSessionId = "sess-" + Date.now();
    }

    if (conversationHistory.length === 0) {
        addHistoryItem(message, activeSessionId);
    }

    const currentFiles = [...selectedFiles];
    appendMessage(message, "user-msg", currentFiles);

    conversationHistory.push({ role: "user", content: message });
    updateHistoryMessages(activeSessionId);

    input.value = "";
    selectedFiles = [];
    renderFilePreviews();

    if (autoSendTimer) clearTimeout(autoSendTimer);

    const loadingHtml = `<div class="nova-star-loader" role="status" aria-label="Nexuz සිතමින් පවතී">
        <svg class="nova-star-svg" viewBox="0 0 48 48" width="34" height="34" aria-hidden="true">
            <defs><linearGradient id="novaStarGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a855f7"/><stop offset="1" stop-color="#3b82f6"/></linearGradient></defs>
            <path class="nova-star-big" fill="url(#novaStarGrad)" d="M24 2C25.6 15.5 32.5 22.4 46 24C32.5 25.6 25.6 32.5 24 46C22.4 32.5 15.5 25.6 2 24C15.5 22.4 22.4 15.5 24 2Z"/>
            <path class="nova-star-small" fill="url(#novaStarGrad)" d="M38 3C38.6 7.6 40.4 9.4 45 10C40.4 10.6 38.6 12.4 38 17C37.4 12.4 35.6 10.6 31 10C35.6 9.4 37.4 7.6 38 3Z"/>
        </svg>
        <span class="nova-star-label">Nexuz සිතමින් පවතී...</span>
    </div>`;
    const loadingId = appendMessage(loadingHtml, "bot-msg", [], true);

    try {
        const userId = currentUser ? currentUser.id : "guest";
        const firstName = currentUser ? currentUser.first_name : "User";
        const fullName = currentUser ? (currentUser.full_name || `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim()) : "User";
        const userEmail = currentUser ? currentUser.email : "";

        const res = await fetch("/api/chat", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                user_id: userId,
                first_name: firstName,
                full_name: fullName,
                email: userEmail,
                message: message + (currentFiles.length > 0 ? ` [Attached Files: ${currentFiles.map(f => f.name).join(", ")}]` : ""),
                enable_search: searchToggle,
                session_id: activeSessionId,
                history: conversationHistory
            })
        });

        const data = await res.json();
        const botMsgElem = document.getElementById(loadingId);

        if (data.error_type === "rate_limit") {
            if (botMsgElem) {
                botMsgElem.innerHTML = `
                    <div class="rate-limit-card">
                        <i class="fa-solid fa-triangle-exclamation warning-icon"></i>
                        <div class="rate-limit-content">
                            <strong>Gemini API Key Limit Reached</strong>
                            <p>${escapeHtml(data.reply)}</p>
                        </div>
                    </div>
                `;
            }
            return;
        }

        const replyText = data.reply || "උත්තරයක් ලබාගැනීමට නොහැකි විය.";
        conversationHistory.push({ role: "assistant", content: replyText });
        updateHistoryMessages(activeSessionId);

        if (botMsgElem) {
            botMsgElem.innerHTML = renderMarkdown(replyText);
        }
    } catch (err) {
        const botMsgElem = document.getElementById(loadingId);
        if (botMsgElem) botMsgElem.innerText = "සන්නිවේදන දෝෂයක් සිදු විය. කරුණාකර නැවත උත්සාහ කරන්න.";
    }
}

function updateHistoryMessages(sessionId) {
    const session = chatHistoryListArray.find(item => item.id === sessionId);
    if (session) {
        session.messages = [...conversationHistory];
        saveHistoryToStorage();
    }
}

function appendMessage(content, className, files = [], isHtml = false) {
    const container = document.getElementById("chatContainer");
    
    const wrapper = document.createElement("div");
    wrapper.className = `msg-bubble-wrapper ${className === 'bot-msg' ? 'bot-wrapper' : 'user-wrapper'}`;

    const msgDiv = document.createElement("div");
    const id = nextMessageId();
    msgDiv.id = id;
    msgDiv.className = `msg-bubble ${className}`;

    if (files && files.length > 0) {
        files.forEach(file => {
            if (file.type.startsWith("image/")) {
                const img = document.createElement("img");
                img.className = "msg-img-preview";
                img.src = URL.createObjectURL(file);
                img.onload = () => URL.revokeObjectURL(img.src);
                msgDiv.appendChild(img);
            } else {
                const badge = document.createElement("div");
                badge.className = "msg-attachment-badge";
                badge.innerHTML = `<i class="fa-solid fa-paperclip"></i> ${escapeHtml(file.name)}`;
                msgDiv.appendChild(badge);
            }
        });
    }

    if (content) {
        const textNode = document.createElement("div");
        if (isHtml) textNode.innerHTML = content;
        else textNode.innerHTML = renderMarkdown(content);
        msgDiv.appendChild(textNode);
    }

    wrapper.appendChild(msgDiv);
    container.appendChild(wrapper);
    container.scrollTop = container.scrollHeight;
    return id;
}

function handleKeyPress(e) {
    if (e.key === "Enter") sendMessage();
}

function toggleMicMenu() {
    const menu = document.getElementById("micOptionsMenu");
    if (menu) menu.classList.toggle("show");
}

document.addEventListener("click", (e) => {
    const micContainer = document.querySelector(".mic-dropdown-container");
    if (micContainer && !micContainer.contains(e.target)) {
        const menu = document.getElementById("micOptionsMenu");
        if (menu) menu.classList.remove("show");
    }
});

function startDirectVoiceChat() {
    const menu = document.getElementById("micOptionsMenu");
    if (menu) menu.classList.remove("show");

    if (!SpeechRecognition) {
        alert("ඔබේ Browser එකේ Voice Recognition පහසුකම නොමැත.");
        return;
    }

    const rec = new SpeechRecognition();
    rec.lang = "si-LK";
    rec.interimResults = false;

    const micBtn = document.getElementById("micBtn");
    if (micBtn) micBtn.classList.add("recording");

    rec.start();

    rec.onresult = (event) => {
        const transcript = event.results[0][0].transcript;
        if (micBtn) micBtn.classList.remove("recording");
        sendMessage(transcript);
    };

    rec.onerror = rec.onend = () => {
        if (micBtn) micBtn.classList.remove("recording");
    };
}

function startVoiceToText() {
    const menu = document.getElementById("micOptionsMenu");
    if (menu) menu.classList.remove("show");

    if (!SpeechRecognition) {
        alert("ඔබේ Browser එකේ Voice Recognition පහසුකම නොමැත.");
        return;
    }

    const rec = new SpeechRecognition();
    rec.lang = "si-LK";
    rec.interimResults = true;

    const micBtn = document.getElementById("micBtn");
    const input = document.getElementById("userInput");
    if (micBtn) micBtn.classList.add("recording");

    rec.start();

    rec.onresult = (event) => {
        let transcript = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
            transcript += event.results[i][0].transcript;
        }
        if (input) input.value = transcript;

        if (autoSendTimer) clearTimeout(autoSendTimer);
        autoSendTimer = setTimeout(() => {
            rec.stop();
            if (micBtn) micBtn.classList.remove("recording");
            if (input && input.value.trim()) sendMessage();
        }, 5000);
    };

    rec.onerror = rec.onend = () => {
        if (micBtn) micBtn.classList.remove("recording");
    };
}

// =========================================================================
// THREE.JS AUDIO-REACTIVE NEON WIREFRAME SPHERE & PARTICLE DUST ENGINE
// =========================================================================

function initThreeGlowVisualizer() {
    const canvasElem = document.getElementById("threeGlowCanvas");
    if (!canvasElem) return;

    if (renderer) {
        renderer.dispose();
    }

    scene = new THREE.Scene();
    camera = new THREE.PerspectiveCamera(60, window.innerWidth / window.innerHeight, 0.1, 1000);
    camera.position.z = 6;

    renderer = new THREE.WebGLRenderer({ canvas: canvasElem, alpha: true, antialias: true });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

    window.addEventListener('resize', onWindowResize);

    const geometry = new THREE.IcosahedronGeometry(2.1, 4);
    const positionAttribute = geometry.attributes.position;
    originalPositions = new Float32Array(positionAttribute.array);

    const material = new THREE.MeshBasicMaterial({
        color: 0x00d2ff,
        wireframe: true,
        transparent: true,
        opacity: 0.88
    });

    sphereMesh = new THREE.Mesh(geometry, material);
    scene.add(sphereMesh);

    const particleGeo = new THREE.BufferGeometry();
    const particleCount = 1400;
    const posArray = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount * 3; i += 3) {
        const theta = Math.random() * Math.PI * 2;
        const phi = Math.acos((Math.random() * 2) - 1);
        const r = 3.2 + Math.random() * 2.2;
        posArray[i] = r * Math.sin(phi) * Math.cos(theta);
        posArray[i + 1] = r * Math.sin(phi) * Math.sin(theta);
        posArray[i + 2] = r * Math.cos(phi);
    }
    particleGeo.setAttribute('position', new THREE.BufferAttribute(posArray, 3));
    const particleMat = new THREE.PointsMaterial({ size: 0.04, color: 0xd946ef, transparent: true, opacity: 0.7 });
    particleDustSystem = new THREE.Points(particleGeo, particleMat);
    scene.add(particleDustSystem);
}

function onWindowResize() {
    if (!camera || !renderer) return;
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
}

function initAudioVisualizer() {
    try {
        if (animFrameId) cancelAnimationFrame(animFrameId);   // never run two render loops
        initThreeGlowVisualizer();
        visualizeAudio();
    } catch (e) {
        console.log("Audio visualizer init error:", e);
    }
}

function visualizeAudio() {
    if (!isLiveVoiceActive) return;

    waveTime += 0.04;

    if (sphereMesh && originalPositions) {
        const positions = sphereMesh.geometry.attributes.position;
        const vertex = new THREE.Vector3();

        const hue = (Math.sin(waveTime * 0.2) + 1) * 0.15 + 0.52;
        sphereMesh.material.color.setHSL(hue, 0.95, 0.6);

        for (let i = 0; i < positions.count; i++) {
            vertex.fromArray(originalPositions, i * 3);
            
            // phase comes from the vertex POSITION (not its index) so shared corners move together and the wireframe never tears
            const phase = vertex.x * 2.3 + vertex.y * 3.1 + vertex.z * 2.7;
            const length = vertex.length() + Math.sin(waveTime * 5 + phase) * (isAiSpeaking ? 0.42 : 0.12);
            vertex.normalize().multiplyScalar(length);

            positions.setXYZ(i, vertex.x, vertex.y, vertex.z);
        }
        positions.needsUpdate = true;
        sphereMesh.rotation.y += 0.005;
        sphereMesh.rotation.x += 0.002;
    }

    if (particleDustSystem) {
        particleDustSystem.rotation.y -= 0.002;
    }

    if (renderer && scene && camera) {
        renderer.render(scene, camera);
    }
    
    animFrameId = requestAnimationFrame(visualizeAudio);
}

function openLiveVoiceMode() {
    isLiveVoiceActive = true;
    isRecognitionRunning = false;
    isLiveThinking = false;
    liveRecFailures = 0;
    liveConversation = [];
    liveSocketEverOpened = false;
    liveSocketRetryCount = 0;
    document.getElementById("liveVoiceOverlay").classList.add("active");

    const displayType = (currentUser && currentUser.display_type) ? currentUser.display_type : "sphere";
    const canvasElem = document.getElementById("threeGlowCanvas");
    const visualizerBox = document.getElementById("classicVisualizerBox");

    if (displayType === "visualizer") {
        if (canvasElem) canvasElem.style.display = "none";
        if (visualizerBox) visualizerBox.style.display = "flex";
    } else {
        if (canvasElem) canvasElem.style.display = "block";
        if (visualizerBox) visualizerBox.style.display = "none";
        initAudioVisualizer();
    }

    const firstName = currentUser ? currentUser.first_name : "User";
    const greetingText = `ආයුබෝවන් ${firstName}, අද මම ඔබට උදව් කළ යුත්තේ කෙසේද?`;

    const statusText = document.getElementById("liveVoiceStatus");
    if (statusText) statusText.innerText = greetingText;

    connectLiveWebSocket();
    
    speakText(greetingText, () => {
        if (isLiveVoiceActive) {
            setTimeout(startLiveListening, 600);
        }
    });
}

function connectLiveWebSocket() {
    const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${wsProtocol}//${window.location.host}/ws/live`;

    if (liveSocket) {
        liveSocket.onclose = null;
        try { liveSocket.close(); } catch (e) {}
        liveSocket = null;
    }
    if (liveSocketPingTimer) {
        clearInterval(liveSocketPingTimer);
        liveSocketPingTimer = null;
    }

    try {
        const socket = new WebSocket(wsUrl);
        liveSocket = socket;

        socket.onopen = () => {
            console.log("Connected to Nexuz Live WebSocket");
            liveSocketRetryCount = 0;
            liveSocketEverOpened = true;
            // hosts / proxies drop idle sockets - the server answers ping with pong to keep the line alive
            liveSocketPingTimer = setInterval(() => {
                if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
            }, 25000);
        };

        socket.onmessage = (event) => {
            let data;
            try {
                data = JSON.parse(event.data);
            } catch (e) {
                return;
            }
            if (data.type === "ai_response") {
                if (liveResponseTimer) {
                    clearTimeout(liveResponseTimer);
                    liveResponseTimer = null;
                }
                // an answer that arrives after the user closed Live mode, or after we already gave up waiting, is ignored
                if (!isLiveVoiceActive || !isLiveThinking) return;

                const reply = data.reply || "සමාවන්න, තේරුණේ නැත.";
                const statusText = document.getElementById("liveVoiceStatus");
                if (statusText) statusText.innerText = reply;
                
                speakText(reply, () => {
                    if (isLiveVoiceActive) {
                        setTimeout(startLiveListening, 500);
                    }
                });
            }
        };

        socket.onclose = () => {
            console.log("Live WebSocket Disconnected");
            if (liveSocketPingTimer) {
                clearInterval(liveSocketPingTimer);
                liveSocketPingTimer = null;
            }
            if (liveSocket === socket) liveSocket = null;
            // Hosts without WebSocket support (e.g. a serverless plan) never open the socket: stop after 2 tries, /api/chat is used instead.
            // After a real connection that dropped: reconnect (a few tries).
            const maxRetries = liveSocketEverOpened ? 5 : 2;
            if (isLiveVoiceActive && liveSocketRetryCount < maxRetries) {
                liveSocketRetryCount += 1;
                setTimeout(() => {
                    if (isLiveVoiceActive && !liveSocket) connectLiveWebSocket();
                }, 1000 * liveSocketRetryCount);
            }
        };
    } catch (e) {
        console.log("WebSocket Connection Error:", e);
    }
}

function closeLiveVoiceMode() {
    isLiveVoiceActive = false;
    isAiSpeaking = false;
    isRecognitionRunning = false;
    isLiveThinking = false;
    liveRecSession += 1;            // late events of the old recognition instance are ignored from now on
    liveSpeakToken += 1;            // cancels a speakText() that is still running
    stopLiveAudio();                // the AI voice must stop immediately when Live mode is closed

    if (recognition) {
        try { 
            recognition.onresult = null;
            recognition.onerror = null;
            recognition.onend = null;
            recognition.abort(); 
        } catch(e){}
        recognition = null;
    }

    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    
    if (micStream) {
        micStream.getTracks().forEach(t => t.stop());
        micStream = null;
    }

    if (animFrameId) {
        cancelAnimationFrame(animFrameId);
        animFrameId = null;
    }

    if (renderer) {
        renderer.dispose();
        renderer = null;
    }

    if (silenceTimer) {
        clearTimeout(silenceTimer);
        silenceTimer = null;
    }
    if (liveResponseTimer) {
        clearTimeout(liveResponseTimer);
        liveResponseTimer = null;
    }
    if (liveSocketPingTimer) {
        clearInterval(liveSocketPingTimer);
        liveSocketPingTimer = null;
    }
    if (liveSocket) {
        liveSocket.onclose = null;   // closing on purpose - do not auto-reconnect
        liveSocket.close();
        liveSocket = null;
    }

    window.removeEventListener('resize', onWindowResize);
    
    const overlay = document.getElementById("liveVoiceOverlay");
    if (overlay) overlay.classList.remove("active");
}

function cleanTextForSpeech(text) {
    if (!text) return "";
    return text
        .replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, ' කේතයක් සපයා ඇත. ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*(.*?)\*\*/g, '$1')
        .replace(/\*(.*?)\*/g, '$1')
        .replace(/#+/g, '')
        .replace(/\[([^\]]+)\]\([^\)]+\)/g, '$1')
        .replace(/[#_*`~>-]/g, ' ')
        .trim();
}

function stopLiveAudio() {
    if (liveAudioEl) {
        const audio = liveAudioEl;
        liveAudioEl = null;
        try {
            audio.pause();
            audio.dispatchEvent(new Event("ended"));   // lets the pending playTtsBlob() promise finish
        } catch (e) {}
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
}

function splitSpeechChunks(text) {
    // Long answers are spoken sentence by sentence: the first (short) chunk starts playing while the next ones are still being generated.
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const sentences = clean.match(/[^.!?।\n]+[.!?।]*/g) || [clean];
    const chunks = [];
    let current = "";
    sentences.forEach((sentence) => {
        const part = sentence.trim();
        if (!part) return;
        const limit = chunks.length === 0 ? 110 : 220;
        if (current && (current + " " + part).length > limit) {
            chunks.push(current);
            current = part;
        } else {
            current = current ? current + " " + part : part;
        }
    });
    if (current) chunks.push(current);
    const result = [];
    chunks.forEach((c) => {
        if (c.length <= 400) { result.push(c); return; }
        (c.match(/.{1,380}(\s|$)/g) || [c]).forEach((piece) => { if (piece.trim()) result.push(piece.trim()); });
    });
    return result;
}

function currentVoiceGender() {
    return (currentUser && currentUser.voice_preference === "female") ? "female" : "male";
}

async function fetchTtsBlob(text, genderOverride, styleOverride) {
    const response = await fetch("/api/tts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            text: text,
            voice: genderOverride || currentVoiceGender(),
            style: styleOverride || (currentUser && currentUser.voice_style) || "nova"
        })
    });
    if (!response.ok) throw new Error("TTS generation failed");
    return await response.blob();
}

function playTtsBlob(blob) {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        liveAudioEl = audio;
        const done = (err) => {
            URL.revokeObjectURL(url);
            if (liveAudioEl === audio) liveAudioEl = null;
            if (err) reject(err); else resolve();
        };
        audio.onended = () => done();
        audio.onerror = () => done(new Error("audio playback error"));
        isAiSpeaking = true;
        audio.play().catch((err) => done(err));
    });
}

function pickBrowserVoice(gender) {
    // Web Speech API has no gender field: choose a Sinhala voice if the browser has one, otherwise guess by voice name
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    const sinhala = voices.filter((v) => /^si/i.test(v.lang));
    const pool = sinhala.length ? sinhala : voices;
    const femaleName = /female|woman|zira|samantha|susan|hazel|heera|aria|jenny|karen|fiona|moira|tessa|victoria|thilini/i;
    const maleName = /\bmale\b|\bman\b|david|mark|daniel|george|alex|ravi|guy|fred|tom|oliver|sameera/i;
    const wanted = gender === "female" ? femaleName : maleName;
    const other = gender === "female" ? maleName : femaleName;
    return pool.find((v) => wanted.test(v.name) && !other.test(v.name)) || pool.find((v) => !other.test(v.name)) || pool[0];
}

function speakWithBrowserVoice(text, onDone, genderOverride) {
    if (!text || !('speechSynthesis' in window)) {
        if (onDone) onDone();
        return;
    }
    window.speechSynthesis.cancel();
    const gender = genderOverride || currentVoiceGender();
    const utterance = new SpeechSynthesisUtterance(text);
    const voice = pickBrowserVoice(gender);
    if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
    } else {
        utterance.lang = "si-LK";
    }
    utterance.pitch = gender === "female" ? 1.25 : 0.8;     // a clear difference even when the voice itself has no gender
    utterance.rate = 1.0;

    let finished = false;
    const finish = () => {
        if (finished) return;
        finished = true;
        clearInterval(watchdog);
        if (onDone) onDone();
    };
    utterance.onend = finish;
    utterance.onerror = finish;
    // some browsers never fire onend for languages they cannot speak
    const startedAt = Date.now();
    const watchdog = setInterval(() => {
        if (!window.speechSynthesis.speaking && !window.speechSynthesis.pending && Date.now() - startedAt > 1200) finish();
    }, 600);
    isAiSpeaking = true;
    window.speechSynthesis.speak(utterance);
}

async function speakText(text, onCompleteCallback = null) {
    if (!text || !text.trim()) {
        if (onCompleteCallback) onCompleteCallback();
        return;
    }

    stopLiveAudio();
    if (recognition) {
        try {
            recognition.onresult = null;
            recognition.onerror = null;
            recognition.onend = null;
            recognition.abort();
        } catch(e){}
        recognition = null;
    }
    liveRecSession += 1;
    isRecognitionRunning = false;
    isLiveThinking = true;            // from now until the voice has finished the mic stays closed

    const myToken = ++liveSpeakToken;
    const cleanedText = cleanTextForSpeech(text);
    const chunks = splitSpeechChunks(cleanedText);
    const finish = () => {
        if (myToken !== liveSpeakToken) return;
        isAiSpeaking = false;
        isLiveThinking = false;
        if (onCompleteCallback) onCompleteCallback();
    };

    let index = 0;
    try {
        let nextBlob = fetchTtsBlob(chunks[0]);
        nextBlob.catch(() => {});
        for (index = 0; index < chunks.length; index++) {
            const blob = await nextBlob;
            if (myToken !== liveSpeakToken || !isLiveVoiceActive) {
                // Live mode was closed (or a newer answer started) while the voice was being generated - stay silent
                if (myToken === liveSpeakToken) isAiSpeaking = false;
                return;
            }
            if (index + 1 < chunks.length) {
                nextBlob = fetchTtsBlob(chunks[index + 1]);      // generate the next sentence while this one plays
                nextBlob.catch(() => {});
            }
            await playTtsBlob(blob);
            if (myToken !== liveSpeakToken || !isLiveVoiceActive) return;
        }
        finish();
    } catch (e) {
        console.error("Edge TTS playback error, falling back to the browser voice:", e);
        if (myToken !== liveSpeakToken || !isLiveVoiceActive) return;
        const rest = chunks.slice(index).join(" ");
        speakWithBrowserVoice(rest || cleanedText, finish);
    }
}

async function playPreviewVoice() {
    // Settings: hearing the chosen voice immediately proves that Male / Female really switch
    const gender = (document.getElementById("voiceSelect") && document.getElementById("voiceSelect").value === "female") ? "female" : "male";
    const style = document.getElementById("voiceStyleSelect") ? document.getElementById("voiceStyleSelect").value : "nova";
    const sample = "ආයුබෝවන්, මම නෙක්සස්. මෙය මගේ කටහඬයි.";
    if (previewAudioEl) {
        try { previewAudioEl.pause(); } catch (e) {}
        previewAudioEl = null;
    }
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    try {
        const blob = await fetchTtsBlob(sample, gender, style);
        const url = URL.createObjectURL(blob);
        const audio = new Audio(url);
        previewAudioEl = audio;
        audio.onended = () => { URL.revokeObjectURL(url); if (previewAudioEl === audio) previewAudioEl = null; };
        await audio.play();
    } catch (e) {
        speakWithBrowserVoice(sample, null, gender);
    }
}

function bindVoicePreview() {
    ["voiceSelect", "voiceStyleSelect"].forEach((id) => {
        const el = document.getElementById(id);
        if (el && !el.dataset.previewBound) {
            el.dataset.previewBound = "1";
            el.addEventListener("change", playPreviewVoice);
        }
    });
}

function startLiveListening() {
    // never listen while the AI is thinking / speaking (this overlap made the mic switch on and off repeatedly)
    if (!isLiveVoiceActive || isRecognitionRunning || isAiSpeaking || isLiveThinking) return;

    if (!SpeechRecognition) {
        const unsupportedStatus = document.getElementById("liveVoiceStatus");
        if (unsupportedStatus) unsupportedStatus.innerText = "ඔබේ Browser එකේ Voice Recognition පහසුකම නොමැත.";
        return;
    }

    // the mic button is the single source of truth: when the user muted the mic, never start listening again by itself
    const liveMicBtn = document.getElementById("liveMicToggle");
    if (liveMicBtn && !liveMicBtn.classList.contains("active")) return;

    if ('speechSynthesis' in window && window.speechSynthesis.speaking) {
        window.speechSynthesis.cancel();
        isAiSpeaking = false;
    }

    const statusText = document.getElementById("liveVoiceStatus");
    const transcriptText = document.getElementById("liveTranscript");

    if (statusText) statusText.innerText = "සවන්දෙමින් පවතී... කතා කරන්න...";

    if (recognition) {
        try { 
            recognition.onresult = null;
            recognition.onerror = null;
            recognition.onend = null;
            recognition.abort(); 
        } catch(e){}
        recognition = null;
    }

    const session = ++liveRecSession;
    try {
        const rec = new SpeechRecognition();
        recognition = rec;
        isRecognitionRunning = true;
        const mobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || "");
        rec.lang = "si-LK";
        rec.interimResults = true;
        rec.continuous = !mobile;    // desktop: one long session (no mic flicker); phones keep the one-phrase mode
        let lastText = "";

        const finishUtterance = (text) => {
            if (session !== liveRecSession) return;
            liveRecSession += 1;                      // the remaining events of this instance (onend / onerror) are now ignored
            isRecognitionRunning = false;
            if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
            try { rec.abort(); } catch (err) {}
            if (recognition === rec) recognition = null;
            processLiveVoiceInput(text);
        };

        rec.onresult = (e) => {
            if (session !== liveRecSession) return;
            liveRecFailures = 0;
            let text = "";
            for (let i = 0; i < e.results.length; i++) {
                text += e.results[i][0].transcript;
            }
            text = text.trim();
            lastText = text;
            if (transcriptText) transcriptText.innerText = text;

            if (silenceTimer) clearTimeout(silenceTimer);
            silenceTimer = setTimeout(() => {
                silenceTimer = null;
                if (text.length > 0 && isLiveVoiceActive) finishUtterance(text);
            }, LIVE_SILENCE_MS);

            const lastResult = e.results[e.results.length - 1];
            if (lastResult && lastResult.isFinal && text.length > 0) finishUtterance(text);
        };

        rec.onerror = (e) => {
            if (session !== liveRecSession) return;
            console.log("Speech recognition error:", e.error);
            if (e.error === "aborted") return;
            if (e.error === "not-allowed" || e.error === "service-not-allowed") {
                isRecognitionRunning = false;
                recognition = null;
                liveRecSession += 1;
                if (statusText) statusText.innerText = "මයික්‍රෆෝන අවසරය ලබා දෙන්න.";
                return;
            }
            if (e.error !== "no-speech") liveRecFailures += 1;     // onend follows and restarts with a back-off
        };

        rec.onend = () => {
            if (session !== liveRecSession) return;
            liveRecSession += 1;
            isRecognitionRunning = false;
            if (recognition === rec) recognition = null;
            if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
            if (!isLiveVoiceActive || isAiSpeaking || isLiveThinking) return;
            if (lastText) {                          // the browser stopped by itself but a sentence was captured - do not lose it
                processLiveVoiceInput(lastText);
                return;
            }
            if (liveRecFailures >= 6) {
                if (statusText) statusText.innerText = "සවන්දීමේ සේවාව දැන් ක්‍රියා නොකරයි. Mic බොත්තම එබීමෙන් නැවත උත්සාහ කරන්න.";
                return;
            }
            const delay = liveRecFailures > 0 ? Math.min(600 * Math.pow(2, liveRecFailures - 1), 6000) : 250;
            setTimeout(startLiveListening, delay);
        };

        rec.start();
    } catch (err) {
        console.log("Speech recognition start error:", err);
        isRecognitionRunning = false;
        recognition = null;
        liveRecFailures += 1;
        if (isLiveVoiceActive && !isAiSpeaking && !isLiveThinking && liveRecFailures < 6) {
            setTimeout(startLiveListening, 800 * liveRecFailures);
        }
    }
}

async function processLiveVoiceInput(userText) {
    if (!userText || !userText.trim()) {
        if (isLiveVoiceActive) setTimeout(startLiveListening, 500);
        return;
    }
    if (isLiveThinking) return;      // a question is already being answered

    isLiveThinking = true;
    const statusText = document.getElementById("liveVoiceStatus");
    const transcriptText = document.getElementById("liveTranscript");
    if (statusText) statusText.innerText = "Nexuz සිතමින් පවතී...";
    if (transcriptText) transcriptText.innerText = "";

    const firstName = currentUser ? currentUser.first_name : "User";
    const userEmail = currentUser ? currentUser.email : "";

    if (liveSocket && liveSocket.readyState === WebSocket.OPEN) {
        liveSocket.send(JSON.stringify({
            type: "user_speech",
            text: userText,
            first_name: firstName,
            email: userEmail
        }));

        // if no answer ever comes back (server restart, dropped connection) do not stay on "thinking" forever
        if (liveResponseTimer) clearTimeout(liveResponseTimer);
        liveResponseTimer = setTimeout(() => {
            liveResponseTimer = null;
            if (isLiveVoiceActive && isLiveThinking && !isAiSpeaking) {
                isLiveThinking = false;
                if (statusText) statusText.innerText = "පිළිතුරක් ලැබුණේ නැත. නැවත උත්සාහ කරන්න...";
                setTimeout(startLiveListening, 800);
            }
        }, 60000);
    } else {
        try {
            // HTTP fallback (no WebSocket): short spoken-style answer, no web search, short memory of this call
            const res = await fetch("/api/chat", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    user_id: currentUser ? currentUser.id : "guest",
                    first_name: firstName,
                    full_name: currentUser ? (currentUser.full_name || `${currentUser.first_name || ''} ${currentUser.last_name || ''}`.trim()) : "User",
                    email: userEmail,
                    message: userText,
                    enable_search: false,
                    live: true,
                    session_id: activeSessionId,
                    history: liveConversation.slice(-6)
                })
            });

            const data = await res.json();
            if (!isLiveVoiceActive) return;
            let reply;
            if (data && data.success === false) {
                reply = "සමාවන්න, මට දැන් පිළිතුරක් දෙන්න බැහැ. කරුණාකර නැවත උත්සාහ කරන්න.";
            } else {
                reply = (data && data.reply) || "සමාවන්න, මට එය තේරුණේ නැත.";
                liveConversation.push({ role: "user", content: userText });
                liveConversation.push({ role: "assistant", content: reply });
                if (liveConversation.length > 12) liveConversation = liveConversation.slice(-12);
            }

            if (statusText) statusText.innerText = reply;
            speakText(reply, () => {
                if (isLiveVoiceActive) {
                    setTimeout(startLiveListening, 500);
                }
            });

        } catch (err) {
            isLiveThinking = false;
            if (statusText) statusText.innerText = "සන්නිවේදන දෝෂයක් සිදු විය.";
            setTimeout(startLiveListening, 2000);
        }
    }
}

function toggleLiveMic() {
    const btn = document.getElementById("liveMicToggle");
    if (btn && btn.classList.contains("active")) {
        btn.classList.remove("active");
        isRecognitionRunning = false;
        liveRecSession += 1;
        if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
        if (recognition) {
            try { 
                recognition.onresult = null;
                recognition.onerror = null;
                recognition.onend = null;
                recognition.abort(); 
            } catch(e){}
            recognition = null;
        }
        document.getElementById("liveVoiceStatus").innerText = "Mic අක්‍රියයි";
    } else if (btn) {
        btn.classList.add("active");
        liveRecFailures = 0;
        startLiveListening();
    }
}
