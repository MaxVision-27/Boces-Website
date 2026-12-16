// ============================================================
// SUPABASE SETUP
// ============================================================
const SUPABASE_URL = 'https://qfvzgmkfkxvvcmixcmzy.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InFmdnpnbWtma3h2dmNtaXhjbXp5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzQyMTQ3NjMsImV4cCI6MjA4OTc5MDc2M30.AKluwHFXo9mrWrhUuoxNquJvzQo_E6nHWH9Sfj_eEEo';

// db is initialized inside DOMContentLoaded so the CDN is guaranteed to be loaded first
let db;
let realDb = null; // set when the Workflow Guide swaps db for its practice fake

// ============================================================
// STATE
// ============================================================
let currentRole = null;
let totalRepairs = 0;
let paperRepairs = null; // repairs done on paper tickets before the site (035)
let appointments = [];
let techs = [];
let grades = []; // ticket_grades rows this account may read (045)
let gradeEditing = null; // the ticket whose grade the admin is changing
let currentTechId = null;
let currentTechName = null;
let currentSession = null; // 'AM' or 'PM' for a tech login (016_am_pm_and_help_desk.sql)
let myTimeLogs = [];
let deletedAppointments = [];
let dropOffs = []; // the line (018_drop_off_requests.sql, 041_line_stays.sql)
let ticketDropOffId = null; // set while New Ticket is filled in from a request
let createdShowing = null; // the new ticket whose Ticket Created box is open (until Done)
let helpDeskDue = null; // a new ticket whose Help Desk Ticket hasn't printed yet
let paperShowing = null; // which form the preview shows, e.g. 'helpdesk-41'
let editingTicketId = null; // set while the form is Edit Details for a ticket
// Session token from staff_login(). Sent as x-staff-token on every
// request so the database's row-level security can tell staff apart
// from the public — tickets, students and hours are staff-only.
let staffToken = null;
// staff.html holds the tools; index.html is the public site.
const STAFF_PAGE = document.body.classList.contains('staff-page');

// ============================================================
// LOAD ALL DATA FROM SUPABASE ON PAGE START
// ============================================================
async function loadData() {
    await Promise.all(STAFF_PAGE ? [loadAppointments(), loadStats(), loadTechs(), loadDropOffs()] : [loadStats()]);
    hydrateTechIdentity();
    if (STAFF_PAGE && currentRole === 'admin') applyLook(adminLook());
    updateRoleDisplay();
}

async function loadAppointments() {
    const { data, error } = await db.from('repair_requests').select('*').is('deleted_at', null).order('created_at', { ascending: false });
    if (error) { console.error('Error loading appointments:', error); return; }
    appointments = data || [];
    const { data: gradeRows, error: gradeError } = await db.from('ticket_grades').select('*');
    if (gradeError) console.error('Error loading grades:', gradeError);
    grades = gradeRows || [];
    calculateTotalRepairs();
    populateAppointmentsModal();
}

async function loadDeletedAppointments() {
    const { data, error } = await db.from('repair_requests').select('*').not('deleted_at', 'is', null).order('deleted_at', { ascending: false });
    if (error) { console.error('Error loading deleted tickets:', error); return; }
    deletedAppointments = data || [];
}

async function loadStats() {
    const { data, error } = await db.from('stats').select('total_repairs, paper_repairs').single();
    if (error) { console.error('Error loading stats:', error); return; }
    if (data) {
        totalRepairs = data.total_repairs;
        paperRepairs = data.paper_repairs ?? 0;
        calculateTotalRepairs(); // staff recount from the tickets, now that the paper number is in
        const el = document.getElementById('totalRepairs');
        if (el) el.textContent = totalRepairs;
        // "0 repairs and counting" reads as a warning, so the line waits for the first one.
        document.getElementById('repairCount')?.toggleAttribute('hidden', !totalRepairs);
    }
}

// Paperwork prints the full name (047); the screen uses the short one.
const fullName = id => { const t = techs.find(t => t.id === id); return t?.full_name || t?.name || ''; };

// A student's class as a colored tag: AM amber, PM indigo (styles.css).
const classTag = session => session
    ? `<span class="class-tag class-${session.toLowerCase()}">${session}</span>`
    : '<span class="class-tag">No class</span>';

async function loadTechs() {
    const { data, error } = await db.from('techs').select('*').order('name', { ascending: true });
    if (error) { console.error('Error loading techs:', error); return; }
    techs = data || [];
}

// Attach the signed-in student's name and look from the roster.
function hydrateTechIdentity() {
    if (!currentTechId || !STAFF_PAGE) return; // the public page doesn't load the roster
    const tech = classRoster().find(t => t.id === currentTechId);
    if (tech) {
        currentTechName = tech.name;
        applyLook(tech.look);
    }
}

// The students in the logged-in tech's class (students with no class set
// show in both, so nobody disappears before an admin sorts them).
function classRoster() {
    return activeTechs().filter(t => !currentSession || !t.session || t.session === currentSession);
}

// Removed students stay in techs so their names still show on old
// tickets, hours and paperwork; lists and logins only show these.
const activeTechs = () => techs.filter(t => !t.removed_at);

// ============================================================
// LOGIN — the admin with the admin password, or a student with their
// school email and the password the admin set for them (033). The server
// remembers which student it is, so there's no name picker.
// ============================================================
function showLoginFields() {
    const student = document.getElementById('loginRole').value === 'tech';
    document.getElementById('loginEmailGroup').hidden = !student;
    document.getElementById('loginForgot').hidden = !student;
}

async function login() {
    const student = document.getElementById('loginRole').value === 'tech';
    const email = document.getElementById('loginEmail').value.trim();
    const password = document.getElementById('loginPassword').value;
    if (student && !email) { alert('Enter your school email.'); return; }
    if (!password) { alert('Enter your password.'); return; }

    let token, techId = null, techClass = null;
    if (student) {
        const { data, error } = await db.rpc('student_login', { p_email: email, p_password: password });
        if (error) { console.error('Login error:', error); alert('Login failed. Check your internet connection and try again.'); return; }
        const row = data?.[0] || {};
        const problems = {
            wrong: 'Wrong email or password.',
            not_set: "Your teacher hasn't set up your login yet. Ask them to.",
            locked: 'Too many wrong passwords. Try again in 15 minutes, or ask your teacher to reset your password.'
        };
        if (row.result !== 'ok') { alert(problems[row.result] || 'Login failed. Try again.'); return; }
        ({ token, tech_id: techId, class: techClass } = row);
    } else {
        const { data, error } = await db.rpc('staff_login', { p_role: 'admin', p_password: password });
        if (error) { console.error('Login error:', error); alert('Login failed. Check your internet connection and try again.'); return; }
        if (!data) { alert('Incorrect password!'); return; }
        token = data;
    }

    staffToken = token;
    currentRole = student ? 'tech' : 'admin';
    currentSession = techClass;
    currentTechId = techId;
    sessionStorage.setItem('bocesStaffToken', token);
    closeModal('loginModal');
    document.getElementById('loginPassword').value = '';

    // Tickets, students and hours only come back once the token is set.
    await loadData();
    if (!student) alert('Login successful!', 'info');
}

async function logout() {
    // The real database, even in practice mode, so the session really ends.
    if (staffToken) await (realDb || db).rpc('staff_logout');

    staffToken = null;
    currentSession = null;
    currentRole = null;
    currentTechId = null;
    currentTechName = null;
    appointments = [];
    deletedAppointments = [];
    techs = [];
    myTimeLogs = [];
    sessionStorage.removeItem('bocesStaffToken');
    location.href = './';
}

// ============================================================
// STUDENTS (Admin) — just a name. No project/group of any kind;
// who's working what is decided per-ticket in the Ticket Pool.
// ============================================================
// Manage Students (Admin): every student with their workload, and a
// page per student with their tickets and logged sessions.
let allTimeLogs = [];
let studentLogins = {}; // tech id → { has_password, locked } (admin only, 033)
let openStudentId = null;

async function openManageStudents(fromTab = false) {
    if (fromTab) openStudentId = null;
    const { data, error } = await db.from('time_logs')
        .select('*')
        .order('work_date', { ascending: false })
        .order('start_time', { ascending: false });
    if (error) { console.error('Error loading time logs:', error); }
    allTimeLogs = data || [];
    await loadStudentLogins();
    populateManageStudentsModal();
    openModal('manageStudentsModal');
}

// CLASS CHECK (Admin) — the start-of-class walk through every open
// ticket, in big type for the board: who's on it and where it is. A row
// opens the ticket's folder.
function openClassCheck() {
    const order = Object.keys(trackStatusMeta);
    const open = appointments.filter(a => !isDone(a.status)).sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
    const names = a => (a.assigned_tech_ids || []).map(id => techs.find(t => t.id === id)?.name).filter(Boolean).join(', ');
    const status = s => `<span class="class-status" style="background:${trackStatusMeta[s].color}; color:${trackStatusMeta[s].text};">${trackStatusMeta[s].staffLabel || trackStatusMeta[s].label}</span>`;
    document.getElementById('classCheckContainer').innerHTML = open.length ? `
        <div class="class-check-wrap"><table class="class-check">
            <thead><tr><th>#</th><th>Device</th><th>Students</th><th>Status</th></tr></thead>
            ${order.filter(s => open.some(a => a.status === s)).map(s => {
                const group = open.filter(a => a.status === s);
                // One section per status, with a divider row naming it.
                return `<tbody><tr class="class-divider"><th colspan="4" scope="colgroup">${trackStatusMeta[s].staffLabel || trackStatusMeta[s].label} (${group.length})</th></tr>
                ${group.map(a => `<tr onclick="openTicketWorkspace(${a.id})">
                    <td>${a.id}</td>
                    <td><button type="button" class="class-open" onclick="event.stopPropagation(); openTicketWorkspace(${a.id})">${escapeHtml(a.make_model || a.device || 'Ticket')}</button></td>
                    <td><strong>${escapeHtml(names(a)) || '<em>Nobody yet</em>'}</strong></td>
                    <td>${status(a.status)}</td>
                </tr>`).join('')}</tbody>`;
            }).join('')}
        </table></div>` : '<p class="ws-hint">No open tickets.</p>';
    showView('classCheckView');
}

function showStudent(techId) {
    openStudentId = techId;
    populateManageStudentsModal();
}

// Tickets they're on now, plus any they logged time on before a handoff.
function studentTickets(techId) {
    const loggedOn = new Set(allTimeLogs.filter(l => l.tech_id === techId).map(l => l.ticket_id));
    return appointments.filter(a => (a.assigned_tech_ids || []).includes(techId) || loggedOn.has(a.id));
}

function studentHours(techId) {
    return allTimeLogs
        .filter(l => l.tech_id === techId)
        .reduce((sum, l) => sum + hoursBetween(l.start_time, l.end_time), 0);
}

function populateManageStudentsModal() {
    const container = document.getElementById('manageStudentsContainer');
    if (!container) return;

    const student = techs.find(t => t.id === openStudentId);
    if (student) {
        container.innerHTML = studentPageHtml(student);
        return;
    }
    openStudentId = null;

    const row = t => {
        const tickets = studentTickets(t.id).filter(a => (a.assigned_tech_ids || []).includes(t.id));
        const active = tickets.filter(a => ['assigned', 'in_progress', 'waiting_part'].includes(a.status)).length;
        const waiting = tickets.filter(a => a.status === 'review').length;
        return `
        <div class="folder-card" style="cursor:default;">
            <span class="folder-top"><strong>${escapeHtml(t.name)} ${classTag(t.session)}</strong> <span class="folder-meta">${studentHours(t.id).toFixed(2)} hr logged</span></span>
            <span class="ws-hint" style="margin:0;">${active} active ticket${active === 1 ? '' : 's'}${waiting ? ` · <strong style="color:#6f42c1;">${waiting} waiting for your check-off</strong>` : ''}</span>
            <span class="ws-hint" style="margin:0;">${loginStatus(t)}</span>
            <div class="ws-actions" style="margin-top:0.4rem;">
                <button class="btn btn-outline btn-sm" onclick="showStudent(${t.id})">Open</button>
                <button class="btn btn-outline btn-sm" onclick="setStudentLogin(${t.id})">Set login</button>
                <button class="btn btn-outline btn-sm" onclick="renameStudent(${t.id})">Rename</button>
                <button class="btn btn-outline btn-sm" onclick="setStudentSession(${t.id}, '${t.session === 'AM' ? 'PM' : 'AM'}')">Move to ${t.session === 'AM' ? 'PM' : 'AM'}</button>
                <button class="btn btn-danger btn-sm" onclick="removeStudent(${t.id})">Remove</button>
            </div>
        </div>`;
    };

    container.innerHTML = `
        <div class="form-group" style="border-bottom: 1px solid var(--border); padding-bottom: 1.25rem; margin-bottom: 1.25rem;">
            <h3 style="margin-bottom:.5rem;">Add a student account</h3>
            <div class="ws-fields">
                <label>Full name <input type="text" id="newStudentFullName" placeholder="Example: Alex Kim" autocomplete="off"
                    oninput="document.getElementById('newStudentShort').textContent = this.value.trim() ? \`Shows on tickets as \${shortName(this.value)}\` : ''"></label>
                <label>Class
                    <select id="newStudentSession">
                        <option value="PM">PM class</option>
                        <option value="AM">AM class</option>
                    </select>
                </label>
                <label>School email <input type="email" id="newStudentEmail" placeholder="name@nasboces.org" autocomplete="off"></label>
                <label>Password <input type="text" id="newStudentPassword" placeholder="At least 8 characters" autocomplete="off" onkeydown="if(event.key==='Enter'){addStudent();}"></label>
            </div>
            <p class="ws-hint" id="newStudentShort" aria-live="polite"></p>
            <button class="btn btn-primary" onclick="addStudent()">Create Account</button>
            <p class="ws-hint" style="margin-top:.5rem;">Give the student their email and password. Only you can change the password later (Set login).</p>
        </div>
        ${activeTechs().length === 0 ? '<p style="text-align:center; color: var(--ink-faint);">No students yet.</p>' : `<div class="folder-list">${activeTechs().map(row).join('')}</div>`}`;
}

function studentPageHtml(student) {
    const tickets = studentTickets(student.id);
    const sessions = allTimeLogs.filter(l => l.tech_id === student.id);
    const ticketFolder = appt => `
        <button type="button" class="folder-card" onclick="openTicketWorkspace(${appt.id})">
            <span class="folder-top"><strong>Ticket #${appt.id} · ${escapeHtml(appt.name)}</strong> <span>${priorityBadge(appt)}${statusBadge(appt.status)}</span></span>
            <span class="folder-issue">${escapeHtml(appt.make_model || appt.device)}: ${escapeHtml(appt.issue)}</span>
            <span class="folder-meta">${(appt.assigned_tech_ids || []).includes(student.id) ? 'On this ticket now' : 'Handed off'} <strong>Open →</strong></span>
        </button>`;

    return `
        <button class="ws-back" onclick="showStudent(null)">← All students</button>
        <div class="ws-header">
            <h2>${escapeHtml(student.name)}</h2>
            <span class="folder-meta">${studentHours(student.id).toFixed(2)} hr logged</span>
        </div>

        <h3 class="list-heading">Tickets (${tickets.length})</h3>
        ${tickets.length ? `<div class="folder-list">${tickets.map(ticketFolder).join('')}</div>` : '<p class="ws-hint">No tickets yet.</p>'}

        <h3 class="list-heading">Work sessions (${sessions.length})</h3>
        <button class="btn btn-outline" style="margin-bottom:.75rem;" onclick="openHoursForm(${student.id})">+ Add hours</button>
        ${sessions.length ? sessions.map(l => `
            <div class="session">
                <div class="session-top">
                    <strong>${new Date(l.work_date + 'T00:00:00').toLocaleDateString()} · ${formatTime12h(l.start_time)} to ${formatTime12h(l.end_time)} (${hoursBetween(l.start_time, l.end_time).toFixed(2)} hr)${sessionBadge(l)}</strong>
                    <span class="folder-meta">Ticket #${l.ticket_id} <button class="btn btn-outline btn-chip" onclick="openHoursForm(${student.id}, ${l.id})">Edit</button></span>
                </div>
                <p>${l.note ? escapeHtml(l.note) : '<em>No note</em>'}</p>
            </div>`).join('') : '<p class="ws-hint">No sessions logged yet.</p>'}`;
}

async function setStudentSession(techId, session) {
    const { error } = await db.from('techs').update({ session }).eq('id', techId);
    if (error) { console.error('Error moving student:', error); alert('Failed to move student.'); return; }
    techs.find(t => t.id === techId).session = session;
    populateManageStudentsModal();
}

// Student logins (033): a school email and a password only the admin sets.
async function loadStudentLogins() {
    const { data, error } = await db.rpc('admin_student_logins');
    if (error) console.error('Error loading logins:', error);
    studentLogins = Object.fromEntries((data || []).map(l => [l.tech_id, l]));
}

function loginStatus(tech) {
    const login = studentLogins[tech.id];
    if (!tech.email || !login?.has_password) return '<strong style="color:var(--warn-ink);">No login yet: press Set login</strong>';
    return `Signs in as ${escapeHtml(tech.email)}${login.locked ? ' · <strong style="color:var(--danger-ink);">Locked (too many wrong passwords): set a new password to unlock</strong>' : ''}`;
}

async function setStudentLogin(techId) {
    const tech = techs.find(t => t.id === techId);
    const hasPassword = studentLogins[techId]?.has_password;
    const email = (await askText({
        title: `Login for ${tech.name}`, label: 'School email', value: tech.email || '',
        placeholder: 'name@nasboces.org', hint: 'Must end in @nasboces.org.', submit: 'Next'
    }))?.trim().toLowerCase();
    if (!email) return;
    const password = await askText({
        title: `Login for ${tech.name}`, label: hasPassword ? 'New password (leave blank to keep it)' : 'Password',
        hint: 'At least 8 characters. Give it to the student; only you can change it. A new password signs them out everywhere.',
        submit: 'Save Login'
    });
    if (password === null) return;

    const { data: result, error } = await db.rpc('admin_set_student_login', { p_tech_id: techId, p_email: email, p_password: password });
    const problems = {
        not_admin: 'Only the admin can set logins.',
        bad_email: 'The email must end in @nasboces.org.',
        email_taken: 'Another student already uses that email.',
        short_password: 'The password needs at least 8 characters.',
        no_password: 'Set a password so they can sign in.'
    };
    if (error || result !== 'ok') { console.error('Error setting login:', error); alert(problems[result] || "Couldn't save the login. Try again."); return; }

    tech.email = email;
    await loadStudentLogins();
    populateManageStudentsModal();
    alert(`Saved. ${tech.name} signs in with ${email}${password ? ' and the new password' : ''}.`, 'info');
}

// Admin: add a missed session or fix one (039 marks it "Edited by
// teacher"). The admin skips the students' hours rules, so any date and
// time works; the times are still quarter hours (017). Students on a
// ticket use it too, to fix or delete its sessions (046); they can't move
// a session to another ticket, and the database checks their changes.
let hoursForm = null; // { techId, logId }

function openHoursForm(techId, logId = null) {
    const student = techs.find(t => t.id === techId);
    const log = logId ? [...workspaceLogs, ...allTimeLogs].find(l => l.id === logId) : null;
    hoursForm = { techId, logId };
    const tickets = [...studentTickets(techId), ...appointments].filter((a, i, all) => all.indexOf(a) === i);
    if (log && !tickets.some(a => a.id === log.ticket_id)) tickets.unshift({ id: log.ticket_id, name: '(deleted ticket)' });
    document.getElementById('hoursTitle').textContent = log ? 'Edit hours' : 'Add hours';
    document.getElementById('hoursFor').textContent = `For ${student.name}.`;
    document.getElementById('hoursTicket').innerHTML = tickets.map(a =>
        `<option value="${a.id}"${a.id === log?.ticket_id ? ' selected' : ''}>Ticket #${a.id} · ${escapeHtml(a.name)}${a.device ? ` · ${escapeHtml(a.device)}` : ''}</option>`).join('');
    const date = document.getElementById('hoursDate');
    date.max = todayDateStr();
    date.value = log?.work_date || todayDateStr();
    document.getElementById('hoursStart').innerHTML = quarterHourOptions(log?.start_time.slice(0, 5));
    document.getElementById('hoursEnd').innerHTML = quarterHourOptions(log?.end_time.slice(0, 5));
    document.getElementById('hoursNote').value = log?.note || '';
    document.getElementById('hoursDelete').hidden = !log;
    const isAdmin = currentRole === 'admin';
    document.getElementById('hoursTicket').closest('.form-group').hidden = !isAdmin;
    document.getElementById('hoursHint').textContent = isAdmin
        ? 'The student sees "Edited by teacher" on this session.'
        : 'Anyone on this ticket can fix a session. Your teacher sees what it said before.';
    openModal('hoursModal');
}

async function saveHoursForm() {
    const field = id => document.getElementById(id).value;
    const row = {
        ticket_id: parseInt(field('hoursTicket')), tech_id: hoursForm.techId, work_date: field('hoursDate'),
        start_time: field('hoursStart'), end_time: field('hoursEnd'), note: field('hoursNote').trim() || null
    };
    if (!row.ticket_id) { alert('Pick the ticket they worked on.'); return; }
    if (!row.work_date || row.work_date > todayDateStr()) { alert('Pick a date up to today.'); return; }
    if (!row.start_time || !row.end_time || hoursBetween(row.start_time, row.end_time) <= 0) { alert('Pick a start time and a later end time.'); return; }

    const query = hoursForm.logId
        ? db.from('time_logs').update(row).eq('id', hoursForm.logId).select('id')
        : db.from('time_logs').insert(row).select('id');
    const { data, error } = await query;
    if (error || !data?.length) { console.error('Error saving hours:', error); alert(error?.code === 'P0001' ? error.message : "Couldn't save the hours. Try again."); return; }
    closeModal('hoursModal');
    await afterHoursChange();
}

async function deleteHours() {
    if (!await confirmAction('Delete this work session? Its hours come off the student\'s total.', 'Delete Session')) return;
    const { data, error } = await db.from('time_logs').delete().eq('id', hoursForm.logId).select('id');
    if (error || !data?.length) { console.error('Error deleting hours:', error); alert(error?.code === 'P0001' ? error.message : "Couldn't delete it. Try again."); return; }
    closeModal('hoursModal');
    await afterHoursChange();
}

// Back to wherever the session was opened: its ticket, or Manage Students.
const afterHoursChange = () => document.getElementById('ticketWorkspaceModal').style.display === 'flex'
    ? openTicketWorkspace(workspaceTicketId) : openManageStudents();

async function renameStudent(techId) {
    const tech = techs.find(t => t.id === techId);
    const name = (await askText({ title: 'Rename student', label: 'Short name', hint: 'Shown on screen and in Working with. Example: Alex K.', value: tech.name, submit: 'Next' }))?.trim();
    if (!name) return;
    const full = await askText({ title: 'Rename student', label: 'Full name', hint: 'Printed on the Hours sheets, Help Desk Ticket and Service Log.', value: tech.full_name || '' });
    if (full === null) return;
    const full_name = full.trim() || null;
    if (name === tech.name && full_name === (tech.full_name || null)) return;

    const { error } = await db.from('techs').update({ name, full_name }).eq('id', techId);
    if (error) { console.error('Error renaming student:', error); alert('Failed to rename student.'); return; }

    Object.assign(tech, { name, full_name });
    techs.sort((a, b) => a.name.localeCompare(b.name));
    if (currentTechId === techId) { currentTechName = name; updateRoleDisplay(); }
    populateManageStudentsModal();
}

// One step: the student and their login (033). The email and password are
// checked first so a half-made account isn't left behind.
// First name and the first letter of the last name: "Jan Manzanares
// Melendez" shows as "Jan M." Paperwork prints the full name.
const shortName = full => {
    const [first, last] = full.trim().split(/\s+/);
    return last ? `${first} ${last[0].toUpperCase()}.` : first;
};

async function addStudent() {
    const field = id => document.getElementById(id);
    const full_name = field('newStudentFullName').value.trim().replace(/\s+/g, ' ');
    const name = shortName(full_name);
    const email = field('newStudentEmail').value.trim().toLowerCase();
    const password = field('newStudentPassword').value;

    if (!full_name.includes(' ')) { alert('Enter the student\'s full name, first and last.'); return; }
    if (!/^[a-z0-9._%+-]+@nasboces\.org$/.test(email)) { alert('The email must end in @nasboces.org.'); return; }
    if (techs.some(t => t.email === email)) { alert('Another student already uses that email.'); return; }
    if (password.length < 8) { alert('The password needs at least 8 characters.'); return; }

    const { data, error } = await db.from('techs').insert({ name, full_name, session: field('newStudentSession').value }).select().single();
    if (error) { console.error('Error adding student:', error); alert('Failed to add student.'); return; }
    techs.push(data);
    techs.sort((a, b) => a.name.localeCompare(b.name));

    const { data: result, error: loginError } = await db.rpc('admin_set_student_login', { p_tech_id: data.id, p_email: email, p_password: password });
    if (loginError || result !== 'ok') {
        console.error('Error setting login:', loginError, result);
        alert(`${name} was added, but the login didn't save. Press Set login on their card to try again.`);
    } else {
        data.email = email;
        ['newStudentFullName', 'newStudentEmail', 'newStudentPassword'].forEach(id => field(id).value = '');
        field('newStudentShort').textContent = '';
        alert(`Account created. ${name} signs in with ${email} and the password you set.`, 'info');
    }
    await loadStudentLogins();
    populateManageStudentsModal();
}

// Removing hides the student (027) rather than deleting them, so their
// logged hours and their name on paperwork stay.
async function removeStudent(techId) {
    if (!await confirmAction('Remove this student? They come off their open tickets. Their logged hours and finished tickets stay.', 'Remove Student')) return;

    const removed_at = new Date().toISOString();
    const { error } = await db.from('techs').update({ removed_at }).eq('id', techId);
    if (error) { console.error('Error removing student:', error); alert('Failed to remove student.'); return; }

    techs.find(t => t.id === techId).removed_at = removed_at;

    // Take them off open tickets (assigned_tech_ids is a plain array, so
    // the app does it). Tickets waiting for check-off or completed keep
    // them: the work is done and the paperwork needs their name.
    const affected = appointments.filter(a => (a.assigned_tech_ids || []).includes(techId) && !['review', 'completed', 'picked_up'].includes(a.status));
    for (const appt of affected) {
        const newIds = appt.assigned_tech_ids.filter(id => id !== techId);
        const newStatus = newIds.length === 0 && appt.status === 'assigned' ? 'pending' : appt.status;
        await db.from('repair_requests').update({ assigned_tech_ids: newIds, status: newStatus }).eq('id', appt.id);
        appt.assigned_tech_ids = newIds;
        appt.status = newStatus;
    }

    populateManageStudentsModal();
    populateAppointmentsModal();
}

// ============================================================
// REPAIR REQUESTS — created directly by a logged-in Tech. No project
// is required; the creating student is assigned automatically and can
// pick up teammates (or be reassigned entirely) later from the pool.
// ============================================================
// School devices (038) sign in with district accounts: don't take that password.
function onDeviceOwnerChange() {
    const school = document.getElementById('techApptOwner').value === 'school';
    document.getElementById('techApptPasswordGroup').hidden = school;
    if (school) document.getElementById('techApptPassword').value = '';
}

const OWNER_LABELS = { school: 'School device', personal: 'Personal device' };

function clearTicketForm() {
    [...Object.values(TICKET_FIELDS), ...PROBLEM_FIELDS.map(([id]) => id)]
        .forEach(id => { if (id !== 'techApptDevice') document.getElementById(id).value = ''; });
    onDeviceOwnerChange();
    showTicketPage(0);
}

// New Ticket is four short pages, so the customer watching sees a few
// questions at a time: who they are, the device, what's wrong, then the
// techs on it. Edit Details stops at page 3 (the techs don't change there).
// Next checks the page's required fields; the steps at the top go back.
let ticketPage = 0;
const TICKET_PAGE_OF = { name: 0, contact_number: 0, device_owner: 1, make_model: 1, issue: 2 };

function showTicketPage(page) {
    const last = editingTicketId ? 2 : 3;
    ticketPage = Math.max(0, Math.min(last, page));
    document.querySelectorAll('#techTicketModal .ticket-page').forEach(p => p.hidden = Number(p.dataset.page) !== ticketPage);
    document.querySelectorAll('#techTicketModal .ticket-progress button').forEach((b, i) => {
        b.toggleAttribute('aria-current', i === ticketPage);
        b.classList.toggle('done', i < ticketPage);
    });
    document.getElementById('techTicketBack').hidden = ticketPage === 0;
    document.getElementById('techTicketNext').hidden = ticketPage === last;
    document.getElementById('techTicketSubmit').hidden = ticketPage !== last;
    document.getElementById('techTicketError').hidden = true;
    document.querySelector(`#techTicketModal .ticket-page[data-page="${ticketPage}"] :is(input, select, textarea)`)?.focus({ preventScroll: true });
}

function nextTicketPage() {
    if (readTicketForm(ticketPage)) showTicketPage(ticketPage + 1);
}

// The extra questions on What's wrong go into the problem text, so the
// Help Desk Ticket and the techs see them. Cosmetic records marks the
// device already had, so nobody thinks the lab made them.
const PROBLEM_FIELDS = [['techApptWhen', 'Started'], ['techApptBefore', 'Right before'], ['techApptTried', 'Already tried'], ['techApptCosmetic', 'Cosmetic']];

// The New Ticket form doubles as Edit Details (apptId set).
function setTicketFormMode(apptId) {
    editingTicketId = apptId;
    document.getElementById('techTicketTitle').textContent = apptId ? `Edit Ticket #${apptId}` : 'New Ticket';
    document.getElementById('techTicketIntro').hidden = !!apptId;
    document.getElementById('techTicketCrewStep').hidden = !!apptId;
    document.getElementById('techTicketSubmit').textContent = apptId ? 'Save Changes' : 'Create Ticket';
    showTicketPage(0);
    document.getElementById('techTicketFrom').hidden = true;
    document.getElementById('techTicketError').hidden = true;
    const password = document.getElementById('techApptPassword');
    if (password.type !== 'password') togglePasswordShown(password.nextElementSibling);
}

// The students on the New Ticket can fix its details until it's completed;
// the admin always can. The database checks the same (042).
const canEditDetails = appt => currentRole === 'admin'
    || (!isDone(appt.status) && (appt.creation_tech_ids || []).includes(currentTechId));

function openEditTicket(apptId) {
    const appt = appointments.find(a => a.id === apptId);
    setTicketFormMode(apptId);
    Object.entries(TICKET_FIELDS).forEach(([col, id]) => document.getElementById(id).value = appt[col] ?? '');
    onDeviceOwnerChange();
    openModal('techTicketModal');
}

async function saveTicketEdits(changes) {
    const apptId = editingTicketId;
    if (!await saveTicket(apptId, changes, 'the changes')) return;
    Object.assign(appointments.find(a => a.id === apptId), changes);
    closeModal('techTicketModal');
    populateAppointmentsModal();
    renderTicketWorkspace();
}

function openTechTicketModal() {
    if (editingTicketId) { setTicketFormMode(null); clearTicketForm(); }
    ticketDropOffId = null;
    document.getElementById('techTicketFrom').hidden = true;
    if (!currentTechId) { alert('Sign in with your own login to make a ticket.'); return; }
    // The customer watches this screen: nothing else open behind the form.
    document.querySelectorAll('.modal').forEach(m => m.style.display = 'none');
    const password = document.getElementById('techApptPassword');
    if (password.type !== 'password') togglePasswordShown(password.nextElementSibling);
    document.getElementById('techReceiving').textContent = currentTechName;
    document.getElementById('techTicketError').hidden = true;
    onDeviceOwnerChange();
    showTicketPage(0);
    const others = classRoster().filter(t => t.id !== currentTechId);
    document.getElementById('techPartnerPicker').innerHTML = others.length ? others.map(t => `
        <label style="display:inline-flex; align-items:center; gap:4px; background: var(--surface); padding:3px 8px; border-radius:10px; border:1px solid #ccc; font-size:0.85rem; font-weight:normal; cursor:pointer;">
            <input type="checkbox" class="partner-pick" value="${t.id}" style="width:auto;">
            ${escapeHtml(t.name)}
        </label>`).join('') : '<span style="color: var(--ink-faint); font-size:0.85rem;">No other students added yet</span>';
    openModal('techTicketModal');
}

// The AM / PM buttons on "Students on this ticket": show only that class's
// students; press it again to show everyone. Hidden students keep their tick.
function filterPickClass(button, cls) {
    const on = button.getAttribute('aria-pressed') !== 'true';
    button.parentElement.querySelectorAll('.class-filter').forEach(b => b.setAttribute('aria-pressed', String(on && b === button)));
    button.closest('.ws-card').querySelectorAll('.pick-chip').forEach(chip => chip.hidden = on && chip.dataset.class !== cls);
}

// Short, easy-to-write-down code (no 0/O/1/I to avoid mix-ups) so a
// customer can look their ticket up later without an account.
function generateTrackingCode() {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let code = '';
    for (let i = 0; i < 6; i++) code += chars[Math.floor(Math.random() * chars.length)];
    return code;
}

// The New Ticket form mirrors the school's Help Desk Ticket
// (forms/help-desk-template.docx), which prints from these fields.
const TICKET_FIELDS = {
    name: 'techApptName', contact_number: 'techApptContact', class_name: 'techApptClass', teacher_name: 'techApptTeacher', room_number: 'techApptRoom',
    device: 'techApptDevice', device_owner: 'techApptOwner', make_model: 'techApptModel', serial_tag: 'techApptSerial',
    computer_password: 'techApptPassword', issue: 'techApptIssue', email: 'techApptEmail'
};

// Reads the form. If something required is missing (on one page, or on
// any) it says what, shows that page and returns null.
function readTicketForm(page = null) {
    const ticket = Object.fromEntries(Object.entries(TICKET_FIELDS)
        .map(([col, id]) => [col, document.getElementById(id).value.trim()]));
    ticket.email = ticket.email.toLowerCase();
    ticket.computer_password ||= null;

    const needed = [['name', 'the customer name'], ['contact_number', 'a contact number'], ['device_owner', 'whose device it is'], ['make_model', 'the computer make/model'], ['issue', "what's going wrong"]]
        .filter(([col]) => !ticket[col] && (page === null || TICKET_PAGE_OF[col] === page));
    if (page === null && needed.length && TICKET_PAGE_OF[needed[0][0]] !== ticketPage) showTicketPage(TICKET_PAGE_OF[needed[0][0]]);
    const missing = needed.filter(([col]) => TICKET_PAGE_OF[col] === ticketPage).map(([, label]) => label);
    const extra = PROBLEM_FIELDS.map(([id, label]) => [label, document.getElementById(id).value.trim()]).filter(([, v]) => v);
    if (ticket.issue && extra.length) ticket.issue = [ticket.issue.replace(/[.!?]?$/, '.'), ...extra.map(([label, v]) => `${label}: ${v.replace(/[.!?]?$/, '.')}`)].join(' ');
    const errorBox = document.getElementById('techTicketError');
    errorBox.hidden = !missing.length;
    const list = missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0];
    errorBox.textContent = missing.length ? `Please add ${list}.` : '';
    if (missing.length) { errorBox.scrollIntoView({ block: 'center' }); return null; }
    return ticket;
}

async function submitTechTicket() {
    const ticket = readTicketForm();
    if (!ticket) return;
    if (editingTicketId) return saveTicketEdits(ticket);

    let data, error;
    for (let attempt = 0; attempt < 5; attempt++) {
        const trackingCode = generateTrackingCode();
        ({ data, error } = await db.from('repair_requests').insert({
            ...ticket,
            status: 'assigned',
            flagged: false,
            flag_reason: null,
            assigned_tech_ids: [currentTechId, ...[...document.querySelectorAll('.partner-pick:checked')].map(cb => parseInt(cb.value))],
            created_by: currentTechName,
            tracking_code: trackingCode,
            ...(ticketDropOffId && { drop_off_id: ticketDropOffId, priority: true })
        }).select().single());

        // 23505 = unique_violation: a taken tracking code gets a new try; a request checked in twice doesn't.
        if (!error || error.code !== '23505' || error.message.includes('drop_off')) break;
    }

    if (error) {
        console.error('Error creating ticket:', error);
        alert(error.message.includes('drop_off') ? 'Someone already checked this customer in.' : 'Failed to create ticket.');
        return;
    }

    appointments.push(data);
    ticketDropOffId = null;
    renderDropOffs();
    populateAppointmentsModal();
    if (currentRole === 'tech') viewMyTickets();
    closeModal('techTicketModal');

    clearTicketForm();

    document.getElementById('createdTrackingCode').textContent = data.tracking_code;
    document.getElementById('printHelpDeskBtn').dataset.ticket = data.id;
    document.getElementById('printSlipBtn').dataset.ticket = data.id;
    // The customer signs the Help Desk Ticket, so the popup stays until
    // it has printed (not in the Workflow Guide's practice).
    createdShowing = helpDeskDue = realDb ? null : data.id;
    showCreatedPrintState();
    openModal('ticketCreatedModal');
}

// Ticket Created: Done (and ×, Escape, a click outside) only after the
// Help Desk Ticket's Print button was pressed.
function showCreatedPrintState() {
    const due = !!helpDeskDue;
    document.getElementById('createdDoneBtn').disabled = due;
    document.getElementById('createdCloseBtn').hidden = due;
    document.getElementById('createdPrintNote').textContent = due
        ? 'Print the Help Desk Ticket before you finish.' : 'Help Desk Ticket printed.';
}

// A form opened from Ticket Created shows on its own, and the popup comes
// back when the form closes, until Done.
function previewFromCreated(preview) {
    document.getElementById('ticketCreatedModal').style.display = 'none';
    preview();
}

function togglePasswordShown(btn) {
    const input = btn.previousElementSibling;
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    btn.textContent = show ? 'Hide' : 'Show';
    btn.setAttribute('aria-pressed', show);
}

async function copyText(text, btn) {
    btn.dataset.label ??= btn.textContent;
    try {
        await navigator.clipboard.writeText(text);
        btn.textContent = 'Copied!';
    } catch {
        btn.textContent = 'Select and copy it';
    }
    setTimeout(() => btn.textContent = btn.dataset.label, 1500);
}

// ============================================================
// PUBLIC TICKET TRACKING (lookup by code, no login needed)
// ============================================================
const trackStatusMeta = {
    pending: { label: 'In the Pool', color: '#ffc107', text: '#333' },
    assigned: { label: 'Assigned', color: '#17a2b8', text: 'white' },
    in_progress: { label: 'In Progress', color: '#0d6efd', text: 'white' },
    waiting_part: { label: 'Waiting for part', color: '#f0ad4e', text: '#3b2500' },
    review: { label: 'Final Check', staffLabel: 'Needs Check-Off', color: '#6f42c1', text: 'white' },
    completed: { label: 'Completed', staffLabel: 'Ready for Pickup', color: '#28a745', text: 'white' },
    picked_up: { label: 'Picked up', color: '#64748b', text: 'white' }
};
// Done = checked off. Picked up (031) comes after: the customer took it home.
const isDone = status => status === 'completed' || status === 'picked_up';
const gradeOf = id => grades.find(g => g.ticket_id === id);
const needsGrade = appt => appt.status === 'picked_up' && !gradeOf(appt.id);
// After a Send Back (036): the note waits for a student's reply, then shows it.
const needsReply = appt => !isDone(appt.status) && !!appt.review_note && !appt.review_reply;
const techReplied = appt => !isDone(appt.status) && !!appt.review_note && !!appt.review_reply;

async function trackRepair() {
    const input = document.getElementById('trackCodeInput');
    const result = document.getElementById('trackResult');
    const code = input.value.trim().toUpperCase();

    if (!code) {
        result.innerHTML = '<p class="track-msg error">Please enter a tracking code.</p>';
        return;
    }

    result.innerHTML = '<p class="track-msg">Looking up your repair...</p>';

    const { data, error } = await db.rpc('track_repair', { p_code: code }).maybeSingle();

    if (error) {
        console.error('Error tracking repair:', error);
        result.innerHTML = '<p class="track-msg error">Something went wrong. Please try again.</p>';
        return;
    }

    if (!data) {
        result.innerHTML = '<p class="track-msg error">No repair found with that code. Double-check it and try again.</p>';
        return;
    }

    const safeCode = code.replace(/[^A-Z0-9]/g, '');
    const saved = savedRepairs().some(r => r.code === safeCode);
    if (saved && isDone(data.status)) markRepairDone(safeCode);
    // Tickets from before 020 have no history yet: their status is all we know.
    const { steps, current } = trackerSteps(data.status, data.history?.length ? data.history : [data.status]);
    result.innerHTML = `
        <div class="tracker">
            <div class="tracker-head">
                <h3>${escapeHtml(data.device)}</h3>
                <span>Dropped off ${new Date(data.created_at).toLocaleDateString()}</span>
            </div>
            <ol class="tracker-steps" aria-label="Repair progress">
                ${steps.map((label, i) => `<li class="${i < current ? 'done' : i === current ? 'current' : ''}"${i === current ? ' aria-current="step"' : ''}>${label}</li>`).join('')}
            </ol>
            <p class="tracker-note">${trackerNote(steps[current], data.part)}</p>
            ${steps[current] === 'Waiting for part' && data.parts?.length ? `<ul class="tracker-parts">${data.parts.filter(p => isLink(p.url)).map(p =>
                `<li>${escapeHtml(p.name)} <a href="${escapeHtml(p.url)}" target="_blank" rel="noopener noreferrer">Buy it here</a></li>`).join('')}</ul>` : ''}
            ${isDone(data.status) ? `<button class="btn-solid" onclick="openReview('${safeCode}')">Leave a review</button>` : ''}
            <label class="remember-repair"><input type="checkbox" ${saved ? 'checked' : ''} onchange="rememberRepair('${safeCode}', this.checked)"> Remember this code on this device</label>
        </div>
    `;
}

// The public tracker, like a food order. It follows the ticket's real
// history (status_history, 020_waiting_for_part.sql): each wait for a part
// adds "Waiting for part" and another "Repairing"; send-backs stay inside
// "Repairing". Steps still to come are added after the current one.
function trackerSteps(status, history) {
    const steps = ['Dropped off', 'Being diagnosed'];
    for (const s of history) {
        if (s === 'in_progress' && steps.at(-1) !== 'Repairing') steps.push('Repairing');
        if (s === 'waiting_part') steps.push('Waiting for part');
    }
    const current = { pending: 0, assigned: 1, in_progress: steps.lastIndexOf('Repairing'), waiting_part: steps.lastIndexOf('Waiting for part') }[status];
    if (steps.at(-1) !== 'Repairing') steps.push('Repairing');
    steps.push('Final check', 'Ready for pickup');
    if (status === 'picked_up') steps.push('Picked up');
    return { steps, current: current >= 0 ? current : status === 'review' ? steps.length - 2 : isDone(status) ? steps.length - 1 : 0 };
}

function trackerNote(step, part) {
    return {
        'Dropped off': "We've got it. A student tech will pick it up soon.",
        'Being diagnosed': "A student tech is figuring out what's wrong. If it needs a part, we'll tell you which one to buy.",
        'Waiting for part': `We're waiting on ${part ? `the part: ${escapeHtml(part)}` : 'a part'}. Bring it to Room C220 when it arrives, and we'll finish the repair in 1–2 days.`,
        'Repairing': 'Tools out. Most repairs take 1–2 days once we have everything we need.',
        'Final check': 'Almost done! A teacher is checking the repair before it goes home.',
        'Ready for pickup': "All fixed. Pick it up in Room C220 (center wing, next to Joe's Store) during class: 7:45–10:20 AM or 11:45 AM–2:20 PM.",
        'Picked up': 'You picked it up. Thanks for coming to the Barry Tech Repair Lab!'
    }[step];
}

// ============================================================
// MY REPAIRS — tracking codes a customer chose to remember. They live
// only in this browser (localStorage), never on our server, and are
// forgotten 30 days after we first see the repair completed.
// ============================================================
const MY_REPAIRS_KEY = 'btMyRepairs';
const FORGET_AFTER_DONE_MS = 30 * 24 * 60 * 60 * 1000;

function savedRepairs() {
    try {
        const list = JSON.parse(localStorage.getItem(MY_REPAIRS_KEY)) || [];
        return list.filter(r => !r.done || Date.now() - r.done < FORGET_AFTER_DONE_MS);
    } catch {
        return [];
    }
}

function setSavedRepairs(list) {
    try { localStorage.setItem(MY_REPAIRS_KEY, JSON.stringify(list)); } catch { /* private mode: nothing kept */ }
}

function rememberRepair(code, on) {
    const list = savedRepairs().filter(r => r.code !== code);
    setSavedRepairs(on ? [...list, { code, done: null }] : list);
    renderMyRepairs();
}

function markRepairDone(code) {
    setSavedRepairs(savedRepairs().map(r => r.code === code && !r.done ? { ...r, done: Date.now() } : r));
}

// Each remembered code with its device and status; tapping one shows it in full.
async function renderMyRepairs() {
    const box = document.getElementById('myRepairs');
    const list = savedRepairs();
    setSavedRepairs(list); // drops the expired ones
    box.hidden = !list.length;
    if (!list.length) return;

    const rows = await Promise.all(list.map(async ({ code }) => {
        const { data } = await db.rpc('track_repair', { p_code: code }).maybeSingle();
        if (!data) return '';
        if (isDone(data.status)) markRepairDone(code);
        const meta = trackStatusMeta[data.status] || { label: data.status, color: '#999', text: 'white' };
        return `<button type="button" class="my-repair" onclick="trackSaved('${code}')">
            <strong>${code}</strong> <span>${escapeHtml(data.device)}</span>
            <span class="status-badge" style="background:${meta.color}; color:${meta.text};">${meta.label}</span></button>`;
    }));
    box.innerHTML = `<p class="my-repairs-title">Your repairs on this device</p>${rows.join('')}`;
}

function trackSaved(code) {
    document.getElementById('trackCodeInput').value = code;
    trackRepair();
}

// ============================================================
// JOIN TODAY'S LINE (public) — a same-day spot for the morning or
// afternoon class, with a line number like a fast food order (021).
// The date, the number, one spot per name and every other rule live in
// request_drop_off(); there is no limit on the line.
// ============================================================
async function openDropOff() {
    document.getElementById('dropOffForm').hidden = false;
    document.getElementById('dropOffDone').hidden = true;
    document.getElementById('dropOffError').hidden = true;
    openModal('dropOffModal');
}

async function submitDropOff(btn) {
    const value = id => document.getElementById(id).value.trim();
    const errorBox = document.getElementById('dropOffError');
    const showError = text => { errorBox.textContent = text; errorBox.hidden = false; errorBox.scrollIntoView({ block: 'center' }); };

    const missing = [[value('dropOffName'), 'your name'], [value('dropOffClass'), 'your class'], [value('dropOffRoom'), 'your room number']]
        .filter(([v]) => !v).map(([, label]) => label);
    if (missing.length) {
        showError(`Please add ${missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0]}.`);
        return;
    }

    btn.disabled = true;
    const { data, error } = await db.rpc('request_drop_off', {
        p_session: null, p_name: value('dropOffName'), p_class: value('dropOffClass'),
        p_room: value('dropOffRoom'), p_device: value('dropOffDevice')
    });
    btn.disabled = false;
    if (error) console.error('Error joining the line:', error);
    const { result, code } = data?.[0] || {};

    const problems = {
        full: "The line is full right now. Come to Room C220 during class, and we'll fill out a ticket with you there.",
        invalid: 'Please fill in every box (keep each one short).'
    };
    // Joining again with the same name gives back the same number.
    if (!code || !['ok', 'duplicate'].includes(result)) {
        showError(problems[result] || 'Something went wrong. Please try again.');
        return;
    }

    document.getElementById('dropOffDoneTitle').innerHTML = result === 'ok'
        ? "You're in line." : "You're already in line.";
    document.getElementById('dropOffCode').textContent = `#${code}`;
    ['dropOffName', 'dropOffClass', 'dropOffRoom'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('dropOffForm').hidden = true;
    document.getElementById('dropOffDone').hidden = false;
}

// ============================================================
// DROP-OFF REQUESTS — customers join the line on the public page
// (request_drop_off), any time; a spot waits until it's checked in.
// Staff see them under Drop-offs; a tech checks one
// in by starting its ticket, which gets priority. Only the admin can
// remove one.
// ============================================================
async function loadDropOffs() {
    const { data, error } = await db.from('drop_off_requests').select('*').order('visit_date').order('created_at');
    if (error) { console.error('Error loading drop-off requests:', error); return; }
    dropOffs = data || [];
}

async function openDropOffs() {
    await loadDropOffs();
    renderDropOffs();
    showView('dropOffsView');
}

// Both classes see every waiting spot, plus the ones checked in today.
const dropOffTicket = r => appointments.find(a => a.drop_off_id === r.id);
const visibleDropOffs = () => dropOffs.filter(r => {
    const ticket = dropOffTicket(r);
    return !ticket || todayDateStr(new Date(ticket.created_at)) === todayDateStr();
});
const waitingInLine = () => dropOffs.filter(r => !dropOffTicket(r)).length;

const joinedLabel = isoDate => isoDate === todayDateStr() ? 'Joined today'
    : `Joined ${new Date(isoDate + 'T00:00:00').toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' })}`;

function renderDropOffs() {
    const container = document.getElementById('dropOffsContainer');
    if (!container) return;
    const waiting = waitingInLine();
    document.querySelectorAll('.drop-off-count').forEach(el => el.textContent = waiting || '');

    // Search by the customer's line number, or by their exact full name
    // (ignoring capitals and extra spaces) if they lost the number, so
    // "Jamie Rivera" never shows "Jamie Riveras".
    const sameName = name => name.trim().replace(/\s+/g, ' ').toLowerCase();
    const search = sameName(document.getElementById('dropOffSearch')?.value || '');
    const number = search.replace(/^#/, '');
    const matches = r => /^\d+$/.test(number) ? String(r.line_code) === number : sameName(r.name) === search;
    const list = visibleDropOffs().filter(r => !search || matches(r));
    if (!list.length) {
        container.innerHTML = search
            ? '<p style="text-align:center; color: var(--ink-faint); padding:2rem;">Nobody in the line has that number or exact name. Check it, or ask for their full name.</p>'
            : '<p style="text-align:center; color: var(--ink-faint); padding:2rem;">Nobody has joined the line yet.</p>';
        return;
    }
    const isAdmin = currentRole === 'admin';
    const card = r => {
        const ticket = dropOffTicket(r);
        const details = [r.class_name, r.room_number && `Room ${r.room_number}`, r.contact_number].filter(Boolean).join(' · ');
        return `
        <div class="folder-card drop-off-card">
            <span class="folder-top"><strong>${r.line_code ? `<span class="line-code">#${r.line_code}</span> ` : ''}${escapeHtml(r.name)}</strong>
                ${ticket ? `<span class="status-badge" style="background:#1e7e34; color:white;">Checked in: Ticket #${ticket.id}</span>` : ''}</span>
            <span class="folder-issue">${escapeHtml([r.make_model || r.device, r.issue].filter(Boolean).join(': '))}</span>
            ${details ? `<span class="folder-meta">${escapeHtml(details)}</span>` : ''}
            ${!ticket && !isAdmin ? `<span class="ws-actions"><button class="btn btn-start btn-sm" onclick="checkInDropOff(${r.id})">Customer is here</button></span>` : ''}
            ${isAdmin ? `<span class="ws-actions"><button class="btn btn-danger btn-sm" onclick="removeDropOff(${r.id})">Remove</button></span>` : ''}
        </div>`;
    };
    container.innerHTML = [...new Set(list.map(r => r.visit_date))].map(day => `
        <h2 class="list-heading">${joinedLabel(day)}</h2>
        <div class="folder-list">${list.filter(r => r.visit_date === day).map(card).join('')}</div>`).join('');
}

// Opens New Ticket filled in from the request; creating it checks them in.
function checkInDropOff(id) {
    const request = dropOffs.find(r => r.id === id);
    openTechTicketModal();
    if (!currentTechId || !request) return; // the "Who are you?" picker opened instead
    Object.entries(TICKET_FIELDS).forEach(([col, field]) => { if (col in request) document.getElementById(field).value = request[col] ?? ''; });
    ticketDropOffId = id;
    const note = document.getElementById('techTicketFrom');
    note.textContent = `Filled in from ${request.name}'s spot in line. Ask them for a contact number, the make/model, the serial tag and what's wrong, then create it. The ticket gets priority.`;
    note.hidden = false;
}

async function removeDropOff(id) {
    if (!await confirmAction('Take them out of the line? The customer is not told.', 'Take Out')) return;
    const { error } = await db.from('drop_off_requests').delete().eq('id', id);
    if (error) { console.error('Error removing drop-off request:', error); alert('Could not remove it.'); return; }
    dropOffs = dropOffs.filter(r => r.id !== id);
    renderDropOffs();
    renderGreeting();
}

// Tickets from a drop-off request are served and repaired first.
const priorityBadge = appt => appt.priority && !isDone(appt.status) ? '<span class="priority-badge">Priority</span> ' : '';
const priorityFirst = (a, b) => (b.priority === true) - (a.priority === true);

// Saves changes to one ticket. If the database refuses it, or the save
// changes no row (its rules can block a write without an error), the
// student is told instead of the page acting as if it saved.
async function saveTicket(apptId, changes, what) {
    const { data, error } = await db.from('repair_requests').update(changes).eq('id', apptId).select('id');
    if (error || !data?.length) {
        console.error(`Error saving ${what}:`, error);
        alert(`Couldn't save ${what}. ${error?.code === 'P0001' ? error.message : 'Check the internet connection and try again. If it keeps happening, log out and back in.'}`);
        return false;
    }
    return true;
}

// ============================================================
// TICKET ASSIGNMENT — one or more students per ticket
// ============================================================
async function updateTicketAssignment(apptId) {
    const checkboxes = document.querySelectorAll(`.assign-tech-${apptId}:checked`);
    const techIds = [...checkboxes].map(cb => parseInt(cb.value));
    const appt = appointments.find(a => a.id === apptId);

    // Nobody on it sends it back to the pool only if work hasn't started;
    // a repair in progress or waiting for check-off keeps its place.
    let newStatus = appt.status;
    if (techIds.length === 0 && appt.status === 'assigned') {
        newStatus = 'pending';
    } else if (techIds.length && appt.status === 'pending') {
        newStatus = 'assigned';
    }

    if (!await saveTicket(apptId, { assigned_tech_ids: techIds, status: newStatus }, 'the students')) return;

    appt.assigned_tech_ids = techIds;
    appt.status = newStatus;

    populateAppointmentsModal();
    renderTicketWorkspace();
    const saved = document.getElementById(`saveStudents-${apptId}`);
    if (saved) {
        saved.textContent = 'Saved';
        setTimeout(() => saved.textContent = 'Save Students', 1500);
    }
}

async function startProgress(apptId) {
    if (!await saveTicket(apptId, { status: 'in_progress' }, 'the repair status')) return;

    const appt = appointments.find(a => a.id === apptId);
    appt.status = 'in_progress';

    populateAppointmentsModal();
    renderTicketWorkspace();
}

// PARTS (044) — each part the customer buys is a link and a name. The
// name comes from the page (the part-name function); when a store blocks
// that, it's guessed from the link and the student checks it. Anyone on
// the ticket can add, rename, remove or bring back a part; removing only
// hides it. parts_used keeps the names for the forms and emails.
const isLink = url => /^https?:\/\/[^\s]+\.[^\s]+$/i.test(url);
const activeParts = () => workspaceParts.filter(p => !p.removed_at);

// Shorter links make simpler QR codes: Amazon's /dp/<id> is enough.
function cleanPartLink(raw) {
    const url = raw.trim();
    const asin = url.match(/^https?:\/\/(www\.)?amazon\.com\/.*?\/(?:dp|gp\/product)\/([A-Z0-9]{10})/i)?.[2];
    return asin ? `https://www.amazon.com/dp/${asin}` : url;
}

// "…/Dell-Latitude-5420-Battery/dp/…" → "Dell Latitude 5420 Battery"
function guessPartName(url) {
    try {
        const words = new URL(url).pathname.split('/').map(decodeURIComponent)
            .filter(seg => /[a-z]/i.test(seg) && /[-_]/.test(seg) && !/\.(html?|php|aspx?)$|^ref=/i.test(seg))
            .sort((a, b) => b.length - a.length)[0];
        return words ? words.replace(/[-_]+/g, ' ').trim() : '';
    } catch { return ''; }
}

// The raw link goes in: the cleaned Amazon link has no words to guess from.
async function lookUpPartName(raw) {
    const url = cleanPartLink(raw);
    try {
        const { data } = await db.functions?.invoke('part-name', { body: { url } }) || {};
        if (data?.name) return data.name;
    } catch (e) { console.error('Part name lookup failed:', e); }
    return guessPartName(raw);
}

async function fillPartName(apptId) {
    const link = document.getElementById(`partLink-${apptId}`);
    const name = document.getElementById(`partName-${apptId}`);
    if (!isLink(link.value.trim()) || (name.value && name.dataset.auto !== name.value)) return;
    name.placeholder = 'Looking up the name...';
    name.value = name.dataset.auto = await lookUpPartName(link.value);
    name.placeholder = 'Type the part name';
}

// Adds the part (or finds it, if that link is already on the ticket).
async function addPart(apptId, url, name) {
    url = cleanPartLink(url);
    if (!isLink(url)) { alert('Paste the full link to the part, starting with https://'); return null; }
    if (!name.trim()) { alert('Type the part name.'); return null; }
    const same = activeParts().find(p => p.url === url);
    if (same) return same;
    const { data, error } = await db.from('ticket_parts')
        .insert({ ticket_id: apptId, url, name: name.trim(), added_by: currentTechId || null }).select('*');
    if (error || !data?.length) { console.error('Error adding part:', error); alert("Couldn't add the part. Try again."); return null; }
    workspaceParts.push(data[0]);
    return data[0];
}

async function addPartFromForm(apptId) {
    const part = await addPart(apptId, document.getElementById(`partLink-${apptId}`).value, document.getElementById(`partName-${apptId}`).value);
    if (part && await savePartNames(apptId)) renderTicketWorkspace();
}

// parts_used = the names of the parts still on the ticket.
async function savePartNames(apptId) {
    const parts_used = activeParts().map(p => p.name).join(', ');
    if (!await saveTicket(apptId, { parts_used }, 'the parts')) return false;
    appointments.find(a => a.id === apptId).parts_used = parts_used;
    return true;
}

async function changePart(partId, changes) {
    const { data, error } = await db.from('ticket_parts').update(changes).eq('id', partId).select('*');
    if (error || !data?.length) { console.error('Error changing part:', error); alert("Couldn't change the part. Try again."); return; }
    Object.assign(workspaceParts.find(p => p.id === partId), data[0]);
    if (await savePartNames(workspaceTicketId)) renderTicketWorkspace();
}

async function renamePart(partId) {
    const part = workspaceParts.find(p => p.id === partId);
    const name = (await askText({ title: 'Rename part', label: 'Part name', value: part.name }))?.trim();
    if (name && name !== part.name) await changePart(partId, { name });
}

async function removePart(partId) {
    if (!await confirmAction('Remove this part from the ticket? You can bring it back from Removed parts.', 'Remove Part')) return;
    await changePart(partId, { removed_at: new Date().toISOString(), removed_by: currentTechId || null });
}

const restorePart = partId => changePart(partId, { removed_at: null, removed_by: null });

// The customer has to buy a part, before the repair starts or partway
// through. The student pastes its link; the ticket waits, and the part
// slip opens so the customer knows exactly what to buy (020, 044).
async function waitForPart(apptId) {
    const link = await askText({
        title: 'Waiting for part', label: "Paste the link to the part", hint: 'The customer gets a QR code to this page, and sees it on their tracker.',
        value: activeParts().at(-1)?.url || '', placeholder: 'https://www.amazon.com/...', submit: 'Next'
    });
    if (link === null) return;
    if (!isLink(link.trim())) { alert('Paste the full link to the part, starting with https://'); return; }
    const url = cleanPartLink(link);
    const known = activeParts().find(p => p.url === url);
    const name = known?.name || await askText({
        title: 'Part name', label: 'Check the part name', hint: 'We filled it in from the link. Fix it if it looks wrong.',
        value: await lookUpPartName(link), submit: 'Mark Waiting'
    });
    if (name === null) return;
    const part = await addPart(apptId, url, name);
    if (!part) return;

    const appt = appointments.find(a => a.id === apptId);
    const update = { status: 'waiting_part', parts_used: activeParts().map(p => p.name).join(', ') };
    if (!await saveTicket(apptId, update, 'Waiting for part')) return;
    Object.assign(appt, update);
    populateAppointmentsModal();
    renderTicketWorkspace();
    previewPartSlip(part.id);
}

// A half page for the customer: the part, its link and a QR code to it.
// It opens big on the screen, so they can scan it there or take it printed.
function previewPartSlip(partId) {
    const part = workspaceParts.find(p => p.id === partId);
    const appt = appointments.find(a => a.id === part.ticket_id);
    const qr = qrcode(0, 'M');
    qr.addData(part.url);
    qr.make();
    const sheets = openPaperPreview(`Part to buy · Ticket #${appt.id}`,
        'The customer can scan the QR code on the screen, or print this and give it to them.', PRINT_BUTTON);
    sheets.innerHTML = `
    <div class="print-sheet customer-slip">
        <div class="slip-text">
            <p class="slip-eyebrow">BarryTech Repair Lab · Room C220</p>
            <h1>Part to buy</h1>
            <p>Ticket <strong>#${appt.id}</strong> · ${escapeHtml([appt.make_model, appt.device].filter(Boolean).join(' · '))}</p>
            <p class="slip-label">Part</p>
            <p class="slip-part">${escapeHtml(part.name)}</p>
            <p>Scan the code to open the part's page, or type this link:</p>
            <p class="slip-link">${escapeHtml(part.url)}</p>
            <p>Buy this exact part, then bring it to Room C220 during class with this paper. Most repairs are done 1–5 days after the part arrives.</p>
        </div>
        <div class="slip-qr">${qr.createSvgTag({ cellSize: 5, margin: 0, scalable: true })}</div>
    </div>`;
    fitPaperPreview();
}

// Students send a finished repair to the admin; only the admin completes
// it (enforced in the database, 014_admin_checkoff.sql).
async function requestCheckoff(apptId) {
    // A sent-back ticket needs the students' reply first; the note and reply stay for the admin.
    if (needsReply(appointments.find(a => a.id === apptId)) && !await replyToNote(apptId)) return;
    if (!await saveTicket(apptId, { status: 'review' }, 'Ready for Check-Off')) return;

    appointments.find(a => a.id === apptId).status = 'review';
    populateAppointmentsModal();
    renderTicketWorkspace();
}

// A student answers the admin's Send Back note. Returns true once saved.
async function replyToNote(apptId) {
    const appt = appointments.find(a => a.id === apptId);
    const reply = (await askText({
        title: 'Reply to the admin', label: 'What did you do about the note?', value: appt.review_reply || '',
        hint: `The admin's note: ${appt.review_note}`, placeholder: 'Example: Replaced the display cable. The flicker is gone at every angle.',
        multiline: true, submit: 'Send Reply'
    }))?.trim();
    if (!reply) return false;
    const update = { review_reply: reply, review_replied_at: new Date().toISOString() };
    if (!await saveTicket(apptId, update, 'your reply')) return false;
    Object.assign(appt, update);
    populateAppointmentsModal();
    renderTicketWorkspace();
    return true;
}

async function sendBack(apptId) {
    const note = await askText({
        title: 'Send it back', label: 'What still needs to be done?', hint: 'The students on this ticket will see this.',
        placeholder: 'Example: The screen still flickers when the lid is half open.', multiline: true, submit: '↩ Send Back'
    });
    if (note === null) return;

    const update = { status: 'in_progress', review_note: note.trim() || null, review_reply: null, review_replied_at: null };
    if (!await saveTicket(apptId, update, 'Send Back')) return;

    Object.assign(appointments.find(a => a.id === apptId), update);
    populateAppointmentsModal();
    renderTicketWorkspace();
}

async function markCompleted(apptId) {
    if (!await saveTicket(apptId, { status: 'completed', review_note: null, review_reply: null, review_replied_at: null }, 'the check-off')) return;

    const appt = appointments.find(a => a.id === apptId);
    Object.assign(appt, { status: 'completed', review_note: null, review_reply: null, review_replied_at: null });

    await syncStats();
    populateAppointmentsModal();
    renderTicketWorkspace();
    alert('Repair marked as completed!', 'info');
}

// One grade per ticket, the same for everyone on it (045). The admin
// gives it once the customer picks the device up; the students on the
// ticket can read it.
function gradeHtml(appt, isAdmin) {
    const g = gradeOf(appt.id);
    if (isAdmin && (!g || gradeEditing === appt.id)) return `
        <form class="grade-form" onsubmit="saveGrade(event, ${appt.id})">
            <strong>Grade this repair.</strong> Everyone on the ticket gets the same grade.
            <label>Grade <input type="number" name="grade" min="0" max="100" required value="${g?.grade ?? ''}"> / 100</label>
            <label class="grade-note">Note <input type="text" name="note" maxlength="500" value="${escapeHtml(g?.note || '')}"></label>
            <button class="btn btn-primary">Save Grade</button>
        </form>`;
    if (!g) return '';
    return `<span style="flex-basis:100%;"><strong>Grade: ${g.grade}/100</strong>${g.note ? `. ${escapeHtml(g.note)}` : ''}${isAdmin ? ` <button class="btn btn-outline btn-chip" onclick="gradeEditing = ${appt.id}; renderTicketWorkspace()">Edit</button>` : ''}</span>`;
}

async function saveGrade(event, apptId) {
    event.preventDefault();
    const form = event.target;
    const row = { grade: Number(form.grade.value), note: form.note.value.trim() || null, graded_at: new Date().toISOString() };
    const { error } = gradeOf(apptId)
        ? await db.from('ticket_grades').update(row).eq('ticket_id', apptId)
        : await db.from('ticket_grades').insert({ ticket_id: apptId, ...row });
    if (error) { console.error('Error saving grade:', error); alert('Could not save the grade.'); return; }
    grades = grades.filter(g => g.ticket_id !== apptId).concat({ ticket_id: apptId, ...row });
    gradeEditing = null;
    populateAppointmentsModal();
    renderTicketWorkspace();
    renderGreeting();
}

// The customer took it home. Only the admin records it (031).
async function markPickedUp(apptId) {
    if (!await saveTicket(apptId, { status: 'picked_up' }, 'Picked Up')) return;
    appointments.find(a => a.id === apptId).status = 'picked_up';
    populateAppointmentsModal();
    renderTicketWorkspace();
}

// Soft-delete: the row (and its tracking code) stays in the database
// with deleted_at set, just hidden from the active pool, so a mistaken
// click can be undone from the "Deleted" filter instead of losing the
// ticket for good.
async function deleteAppointment(apptId) {
    if (!await confirmAction('Delete this ticket? It leaves the pool but can be restored from the "Deleted" filter.', 'Delete Ticket')) return;

    if (!await saveTicket(apptId, { deleted_at: new Date().toISOString() }, 'the delete')) return;

    appointments = appointments.filter(a => a.id !== apptId);
    await syncStats();
    if (isWorkspaceOpen()) leaveWorkspace();
    else populateAppointmentsModal();
}

async function restoreAppointment(apptId) {
    const { data, error } = await db.from('repair_requests').update({ deleted_at: null }).eq('id', apptId).select().single();
    if (error) { console.error('Error restoring ticket:', error); alert("Couldn't restore the ticket. Try again."); return; }

    deletedAppointments = deletedAppointments.filter(a => a.id !== apptId);
    appointments.push(data);
    await syncStats();
    populateAppointmentsModal();
}

async function permanentlyDeleteAppointment(apptId) {
    if (!await confirmAction('Permanently delete this ticket? This cannot be undone.', 'Delete Forever')) return;

    const { data, error } = await db.from('repair_requests').delete().eq('id', apptId).select('id');
    if (error?.code === '23503') { alert('Students logged work on this ticket, so it stays in Deleted to keep their hours.', 'info'); return; }
    if (error || !data?.length) { console.error('Error permanently deleting:', error); alert("Couldn't delete the ticket. Try again."); return; }

    deletedAppointments = deletedAppointments.filter(a => a.id !== apptId);
    populateAppointmentsModal();
}

// The admin resets the TV board's password here (034), saved the way the
// TV's sign-in checks it. The TV is signed out and needs the new one.
async function setTvPassword() {
    const password = await askText({
        title: 'TV password', label: 'New TV password',
        hint: 'At least 8 characters. The TV signs out; sign it back in at btrepairlabs.com/tv.html with this password.',
        submit: 'Save TV Password'
    });
    if (password === null) return;

    const { data: result, error } = await db.rpc('admin_set_tv_password', { p_password: password });
    const problems = { not_admin: 'Only the admin can change the TV password.', short_password: 'The TV password needs at least 8 characters.' };
    if (error || result !== 'ok') { console.error('Error setting TV password:', error); alert(problems[result] || "Couldn't save the TV password. Try again."); return; }
    alert('TV password saved. The TV is signed out: sign it back in with the new password.', 'info');
}

// ============================================================
// STATS — total repairs is now just a count of completed tickets,
// with a manual override still available for edge cases.
// ============================================================
async function syncStats() {
    calculateTotalRepairs();
    await db.from('stats').update({ total_repairs: totalRepairs }).eq('id', 1);
}

function calculateTotalRepairs() {
    // The public can't read tickets, so for them the count on the page
    // comes from the stats row (loadStats) rather than being recounted.
    // Staff count the paper repairs plus the ones completed on the site.
    if (!currentRole || !STAFF_PAGE || paperRepairs === null) return;
    totalRepairs = paperRepairs + appointments.filter(a => isDone(a.status)).length;
    const el = document.getElementById('totalRepairs');
    if (el) el.textContent = totalRepairs;
}

function populateStatsModal() {
    const onSite = appointments.filter(a => isDone(a.status)).length;
    document.getElementById('totalRepairsInput').value = paperRepairs ?? 0;
    document.getElementById('statsOnSite').textContent = onSite;
}

// The admin sets how many repairs were done on paper; the site adds its own.
async function updateStats() {
    const paper = parseInt(document.getElementById('totalRepairsInput').value);
    if (isNaN(paper) || paper < 0) { alert('Enter how many repairs were done on paper (0 or more).'); return; }
    const total = paper + appointments.filter(a => isDone(a.status)).length;

    const { error } = await db.from('stats').update({ paper_repairs: paper, total_repairs: total }).eq('id', 1);
    if (error) { console.error('Error updating stats:', error); alert("Couldn't save. Try again."); return; }
    paperRepairs = paper;
    totalRepairs = total;

    closeModal('updateStatsModal');
    alert('Statistics updated!', 'info');
}

// ============================================================
// REVIEWS
// ============================================================
// Tags for each star level
const reviewTagsByRating = {
    5: [
        'Super fast repair',
        'Incredibly friendly',
        'Outstanding service',
        'Perfectly fixed',
        'Handled with great care',
        'Excellent communication',
        'Amazing value',
        'Very knowledgeable',
        'Finished ahead of time',
        'Highly recommend',
        'Exceeded expectations',
        'Best repair experience'
    ],
    4: [
        'Fast repair',
        'Friendly staff',
        'Great service',
        'Fixed my issue',
        'Handled my device carefully',
        'Good communication',
        'Good value',
        'Knowledgeable team',
        'Completed on time',
        'Would recommend',
        'Minor issue but resolved'
    ],
    3: [
        'Took a bit longer than expected',
        'Communication could improve',
        'Issue was mostly fixed',
        'Experience was okay',
        'Fair value',
        'Could be more organized',
        'Needed a follow-up visit',
        'Decent service overall'
    ],
    2: [
        'Took too long',
        'Poor communication',
        'Issue not fully resolved',
        'Disappointing experience',
        'Not worth the wait',
        'Disorganized process',
        'Unclear about repair status',
        'Had to come back multiple times'
    ],
    1: [
        'Issue not fixed at all',
        'Very poor experience',
        'Extremely long wait',
        'No communication',
        'Device not handled carefully',
        'Waste of time',
        'Would not recommend',
        'Very disappointed'
    ]
};

// From the review buttons; a finished repair's tracking result fills in its code.
function openReview(code = '') {
    document.getElementById('reviewCode').value = code;
    openModal('reviewModal');
}

function updateReviewTags() {
    const rating = parseInt(document.getElementById('reviewRating').value);
    const tags = reviewTagsByRating[rating] || [];
    const container = document.getElementById('reviewTags');

    container.innerHTML = tags.map(tag => `
        <button type="button" class="review-tag" onclick="toggleTag(this)">${tag}</button>
    `).join('');
}

function toggleTag(btn) {
    btn.classList.toggle('selected');
}

async function submitReview() {
    const rating = parseInt(document.getElementById('reviewRating').value);
    const selectedTags = [...document.querySelectorAll('.review-tag.selected')]
        .map(btn => btn.textContent.trim());

    if (selectedTags.length === 0) {
        alert('Please select at least one option.');
        return;
    }

    const code = document.getElementById('reviewCode').value.trim().toUpperCase();
    if (!code) { alert('Please enter the tracking code from your repair.'); return; }

    const comment = selectedTags.join(' · ');

    // One review per repair: the database checks the code and that it hasn't been used.
    const { data: result, error } = await db.rpc('submit_review', { p_code: code, p_rating: rating, p_comment: comment });
    if (error) { console.error('Error submitting review:', error); alert('Failed to submit review.'); return; }
    if (result === 'bad_code') { alert("We couldn't find a repair with that tracking code. Check the code and try again."); return; }
    if (result === 'not_done') { alert("That repair isn't finished yet. You can leave a review once it's ready for pickup."); return; }
    if (result === 'used') { alert('That tracking code was already used for a review. Each repair can be reviewed once.'); return; }
    if (result !== 'ok') { alert('Failed to submit review.'); return; }

    document.getElementById('reviewCode').value = '';
    document.querySelectorAll('.review-tag.selected').forEach(btn => btn.classList.remove('selected'));

    closeModal('reviewModal');
    renderReviews();
    alert('Thank you for your feedback!', 'info');
}

async function renderReviews() {
    const container = document.getElementById('reviewsContainer');
    if (!container) return;

    const { data, error } = await db.from('reviews').select('*').order('created_at', { ascending: false });
    if (error) { console.error('Error loading reviews:', error); return; }

    if (!data || data.length === 0) {
        container.innerHTML = `<div class="empty-state">
            <p><strong>Be the first to review!</strong> Got your device back? Tell us how we did. Our techs promise to only blush a little.</p>
        </div>`;
        return;
    }

    container.innerHTML = data.map(r => `
        <div class="info-card">
            <h3>${'⭐'.repeat(r.rating)}</h3>
            <div style="display:flex; flex-wrap:wrap; gap:6px; margin:0.5rem 0;">
                ${r.comment.split(' · ').map(tag => `
                    <span style="background:#001f3f; color:white; padding:4px 10px; border-radius:15px; font-size:0.85rem;">
                        ${tag}
                    </span>
                `).join('')}
            </div>
            ${currentRole === 'admin' ? `
            <button class="btn btn-secondary"
                style="margin-top:0.5rem; background:#dc3545; padding:0.3rem 1rem;"
                onclick="deleteReview(${r.id})">Delete</button>
            ` : ''}
        </div>
    `).join('');

    if (window.refreshCardTilt) window.refreshCardTilt();
}

async function deleteReview(reviewId) {
    if (!await confirmAction('Delete this review?', 'Delete Review')) return;
    const { error } = await db.from('reviews').delete().eq('id', reviewId);
    if (error) { console.error('Error deleting review:', error); return; }
    renderReviews();
}

// ============================================================
// PRICING & PARTS DICTIONARY — public, static content. Every price
// is for the part only (labor is always free). Each device listing
// links to its dictionary entry with a plain #part-<id> anchor.
// ============================================================
const partsDictionary = {
    screen: {
        name: 'Screen (display)',
        does: 'Shows the picture and, on phones and tablets, senses your touch.',
        signs: [
            'Cracked or shattered glass',
            'Black, flickering, or striped display',
            'Touch doesn’t respond in some spots',
            'Dark blotches, lines, or dead pixels'
        ],
        search: 'Search "[your exact model] screen replacement". For phones and tablets, get the full display assembly (screen and touch layer together) unless we tell you only the glass is broken. For laptops, search "[your exact model] LCD panel", or the panel part number we give you.'
    },
    battery: {
        name: 'Battery',
        does: 'Stores power so the device runs when it’s unplugged.',
        signs: [
            'Dies quickly or shuts off with charge left',
            'Won’t charge past a certain percent',
            'Only works while plugged in',
            'Swollen: the screen or case is lifting or the back bulges. Stop using it and bring it in.'
        ],
        search: 'Search "[your exact model] replacement battery". Match the voltage and capacity (mAh or Wh) printed on the old battery, and buy from a seller with good reviews rather than the cheapest no-name listing.'
    },
    'charging-port': {
        name: 'Charging port',
        does: 'Where the charging cable plugs in. It carries power, and on phones and tablets, data too.',
        signs: [
            'Won’t charge, or charges only when the cable is held at an angle',
            'The cable feels loose or falls out',
            'Not recognized when plugged into a computer',
            'Lint in the port causes the same symptoms, so we’ll check and clean it before you buy anything'
        ],
        search: 'Phones and tablets: search "[your exact model] charging port flex cable". Laptops with a round charger plug: search "[your exact model] DC jack".'
    },
    'back-glass': {
        name: 'Back glass',
        does: 'The glass panel on the back of many phones. It protects the inside and lets wireless charging through.',
        signs: [
            'Cracked or shattered back',
            'Sharp edges or glass flaking off'
        ],
        search: 'Search "[your exact model] back glass replacement". Check whether it includes the camera lens cover and adhesive.'
    },
    camera: {
        name: 'Camera',
        does: 'Takes photos and video. Phones have separate front and rear cameras.',
        signs: [
            'Photos stay blurry and won’t focus',
            'Black screen in the camera app',
            'The lens shakes or clicks',
            'Cracked lens cover (sometimes only the cover needs replacing)'
        ],
        search: 'Search "[your exact model] rear camera" or "[your exact model] front camera". If only the lens cover is cracked, search "[your exact model] camera lens glass" instead. It costs much less.'
    },
    keyboard: {
        name: 'Laptop keyboard',
        does: 'The laptop’s built-in keys.',
        signs: [
            'Keys don’t work, stick, or type the wrong letter',
            'Keys are missing or broken off',
            'Damage after a spill'
        ],
        search: 'Search "[your exact model] replacement keyboard" and match the layout (US English) and whether it’s backlit. On some laptops the keyboard is built into the top case, so we’ll give you the exact part number.'
    },
    ram: {
        name: 'RAM (memory)',
        does: 'Short-term working memory. More RAM lets you run more apps and browser tabs at once.',
        signs: [
            'Very slow with several apps or tabs open',
            'Random freezes or blue screens',
            'Beeps or a blank screen when starting up',
            'Shows less memory than it should'
        ],
        search: 'Match what we tell you: type (DDR4 or DDR5), size, speed, and shape ("SO-DIMM" for laptops, "DIMM" for desktops). Example: "16GB DDR4 3200 SO-DIMM".'
    },
    ssd: {
        name: 'Storage (SSD)',
        does: 'Keeps your files, apps, and operating system, even with the power off.',
        signs: [
            'Takes minutes to start up, or is slow at everything',
            '"No boot device" or "operating system not found" message',
            'Files disappear or won’t open',
            'Clicking noises (older hard drives)'
        ],
        search: 'Match the connection we tell you: "M.2 NVMe", "M.2 SATA", or "2.5-inch SATA". Example: "1TB M.2 NVMe SSD". Stick to well-known brands, and ask us about moving your files over.'
    },
    charger: {
        name: 'Laptop charger',
        does: 'The power adapter that charges a laptop.',
        signs: [
            'The laptop won’t charge but the battery is fine',
            'Frayed or bent cable, or a loose tip',
            'The charger’s light doesn’t turn on',
            'Gets very hot'
        ],
        search: 'Match the wattage (W) and plug on your old charger or the bottom of the laptop. For USB-C laptops, get a USB-C PD charger with the same or higher wattage. Example: "65W USB-C laptop charger".'
    },
    'cooling-fan': {
        name: 'Cooling fan',
        does: 'Moves air through the computer so the processor doesn’t overheat.',
        signs: [
            'Loud grinding or rattling',
            'Gets very hot, then slows down or shuts off',
            'The fan never spins'
        ],
        search: 'Laptops: search "[your exact model] CPU cooling fan". Desktops: we’ll tell you the size (for example "120mm case fan") or which processor cooler fits.'
    },
    'power-supply': {
        name: 'Power supply (PSU)',
        does: 'Turns wall power into the power a desktop computer’s parts use.',
        signs: [
            'The computer won’t turn on at all',
            'Shuts off or restarts by itself under load',
            'Burning smell or buzzing. Unplug it and bring it in.'
        ],
        search: 'Match the wattage we recommend and the size (usually ATX), from a well-known brand with an 80 Plus rating. Example: "650W 80 Plus Bronze ATX power supply".'
    },
    'cmos-battery': {
        name: 'CMOS battery',
        does: 'A coin-sized battery that keeps a desktop’s clock and startup settings while it’s unplugged.',
        signs: [
            'The date and time reset whenever it’s unplugged',
            'Startup settings reset, or a "CMOS checksum" error'
        ],
        search: 'Almost always a "CR2032" coin battery, sold wherever batteries are.'
    }
};

const devicePriceList = [
    { device: 'Phone', repairs: [
        { part: 'screen', label: 'Screen', price: '$40–$150' },
        { part: 'battery', label: 'Battery', price: '$20–$50' },
        { part: 'charging-port', label: 'Charging port', price: '$10–$30' },
        { part: 'back-glass', label: 'Back glass', price: '$10–$40' },
        { part: 'camera', label: 'Camera', price: '$15–$60' }
    ] },
    { device: 'Tablet', repairs: [
        { part: 'screen', label: 'Screen', price: '$50–$200' },
        { part: 'battery', label: 'Battery', price: '$25–$60' },
        { part: 'charging-port', label: 'Charging port', price: '$10–$30' }
    ] },
    { device: 'Laptop', repairs: [
        { part: 'screen', label: 'Screen', price: '$60–$200' },
        { part: 'battery', label: 'Battery', price: '$30–$60' },
        { part: 'keyboard', label: 'Keyboard', price: '$20–$60' },
        { part: 'ram', label: 'RAM upgrade', price: '$20–$80' },
        { part: 'ssd', label: 'Storage (SSD)', price: '$30–$100' },
        { part: 'charger', label: 'Charger', price: '$20–$60' },
        { part: 'cooling-fan', label: 'Cooling fan', price: '$10–$30' }
    ] },
    { device: 'Computer (desktop)', repairs: [
        { part: 'ram', label: 'RAM upgrade', price: '$20–$80' },
        { part: 'ssd', label: 'Storage (SSD)', price: '$30–$100' },
        { part: 'power-supply', label: 'Power supply', price: '$40–$100' },
        { part: 'cooling-fan', label: 'Cooling fan', price: '$10–$30' },
        { part: 'cmos-battery', label: 'CMOS battery', price: '$3–$10' }
    ] }
];

// iPhones type curly apostrophes; the content uses them too.
function normalizeSearch(text) {
    return text.toLowerCase().replace(/[‘’]/g, "'");
}

function renderPricing() {
    document.getElementById('deviceGrid').innerHTML = devicePriceList.map(({ device, repairs }) => `
        <article class="device-card">
            <h4>${device}</h4>
            <ul class="price-list">
                ${repairs.map(r => `
                    <li>
                        <a class="part-link" href="#part-${r.part}" onclick="showPart('${r.part}')">${r.label}</a>
                        <span class="price">${r.price}</span>
                    </li>`).join('')}
            </ul>
        </article>`).join('');

    document.getElementById('partsList').innerHTML = Object.entries(partsDictionary).map(([id, p]) => `
        <article class="part-entry" id="part-${id}">
            <h4>${p.name}</h4>
            <dl>
                <dt>What it does</dt>
                <dd>${p.does}</dd>
                <dt>Signs it has failed</dt>
                <dd><ul>${p.signs.map(s => `<li>${s}</li>`).join('')}</ul></dd>
                <dt>What to search for</dt>
                <dd>${p.search.replace(/"([^"]+)"/g, '<span class="search-term">$1</span>')}</dd>
            </dl>
        </article>`).join('');
}

// Price links open the closed dictionary, then scroll themselves: the
// browser's own #hash jump runs before the dropdown has laid out.
function showPart(id) {
    document.getElementById('partsDetails').open = true;
    document.getElementById('partsSearch').value = '';
    filterParts('');
    document.getElementById('part-' + id).scrollIntoView();
}

function filterParts(query) {
    const words = normalizeSearch(query).split(/\s+/).filter(Boolean);
    const entries = [...document.querySelectorAll('.part-entry')];
    entries.forEach(el => {
        const text = normalizeSearch(el.textContent);
        el.classList.toggle('hidden', !words.every(w => text.includes(w)));
    });
    document.getElementById('partsEmpty').classList.toggle('hidden', entries.some(el => !el.classList.contains('hidden')));
}

// ============================================================
// DISPLAY / UI
// ============================================================
function updateRoleDisplay() {
    const indicator = document.getElementById('roleIndicator');
    // The public page has no panels; dummies keep the code below simple.
    const adminPanel = document.getElementById('adminPanel') || document.createElement('div');
    const techToolbar = document.getElementById('techToolbar') || document.createElement('div');
    if (STAFF_PAGE) populateAppointmentsModal();

    if (currentRole === 'admin') {
        indicator.textContent = 'Admin';
        indicator.classList.remove('hidden');
        adminPanel.style.display = 'block';
        techToolbar.style.display = 'none';
    } else if (currentRole === 'tech') {
        indicator.innerHTML = `${currentSession ? classTag(currentSession) + ' ' : ''}Tech${currentTechName ? `: ${escapeHtml(currentTechName)}` : ''}`;
        indicator.classList.remove('hidden');
        adminPanel.style.display = 'none';
        techToolbar.style.display = 'block';
    } else {
        indicator.classList.add('hidden');
        adminPanel.style.display = 'none';
        techToolbar.style.display = 'none';
    }

    document.querySelectorAll('[data-signed-out]').forEach(el => el.hidden = !!currentRole);
    document.querySelectorAll('[data-signed-in]').forEach(el => el.hidden = !currentRole);
    document.querySelectorAll('[data-admin-only]').forEach(el => el.hidden = currentRole !== 'admin');
    document.querySelectorAll('[data-tech-only]').forEach(el => el.hidden = currentRole !== 'tech');
    if (STAFF_PAGE) renderDropOffs();
    if (STAFF_PAGE && currentRole) markNewUpdates();
    if (STAFF_PAGE && currentRole && !document.querySelector('.staff-view[style*="flex"]')) showHomeView();

    calculateTotalRepairs();
    renderReviews();
}

// ============================================================
// TICKET POOL (Admin) — every ticket as a folder, grouped by status.
// Opening one shows the same Ticket Workspace techs use, plus the
// admin's controls (assign students, delete). The search and filter
// controls live in index.html so typing doesn't rebuild them.
// ============================================================
async function onStatusFilterChange() {
    if (document.getElementById('statusFilter').value === 'deleted') await loadDeletedAppointments();
    populateAppointmentsModal();
}

function filterByEmail(email) {
    document.getElementById('nameSearch').value = email;
    document.getElementById('statusFilter').value = 'all';
    populateAppointmentsModal();
}

function emailCounts() {
    const counts = {};
    appointments.forEach(a => {
        if (a.email) counts[a.email.toLowerCase()] = (counts[a.email.toLowerCase()] || 0) + 1;
    });
    return counts;
}

function populateAppointmentsModal() {
    const container = document.getElementById('appointmentsContainer');
    if (!container) return;
    renderGreeting(); // its counts follow the tickets

    const query = document.getElementById('nameSearch').value.trim().toLowerCase();
    const filterStatus = document.getElementById('statusFilter').value;
    const sortOrder = document.getElementById('sortFilter').value;
    const matches = a => !query || a.name.toLowerCase().includes(query) || (a.email || '').toLowerCase().includes(query);
    const byDate = field => (a, b) => (sortOrder === 'newest' ? -1 : 1) * (new Date(a[field]) - new Date(b[field]));

    if (filterStatus === 'deleted') {
        const deleted = deletedAppointments.filter(matches).sort(byDate('deleted_at'));
        container.innerHTML = deleted.length === 0
            ? '<p style="text-align:center; color: var(--ink-faint);">No deleted tickets.</p>'
            : `<div class="folder-list">${deleted.map(appt => `
                <div class="folder-card" style="cursor:default;">
                    <span class="folder-top"><strong>Ticket #${appt.id} · ${escapeHtml(appt.name)}</strong> <span class="status-badge" style="background:#dc3545; color:white;">Deleted</span></span>
                    <span class="folder-issue">${escapeHtml(appt.make_model || appt.device)}: ${escapeHtml(appt.issue)}</span>
                    <span class="folder-meta">Deleted ${new Date(appt.deleted_at).toLocaleDateString()}</span>
                    <div class="ws-actions" style="margin-top:0.4rem;">
                        <button class="btn btn-approve btn-sm" onclick="restoreAppointment(${appt.id})">Restore</button>
                        <button class="btn btn-danger btn-sm" onclick="permanentlyDeleteAppointment(${appt.id})">Delete Forever</button>
                    </div>
                </div>`).join('')}</div>`;
        return;
    }

    const waiting = appointments.filter(a => a.status === 'review').length;
    document.getElementById('checkoffCount').textContent = waiting || '';

    const counts = emailCounts();
    const duplicateEmails = Object.keys(counts).filter(email => counts[email] > 1);
    const filtered = appointments
        .filter(matches)
        .filter(a => filterStatus === 'all' || a.status === filterStatus)
        .sort(byDate('created_at'))
        .sort(priorityFirst);

    let html = '';
    if (duplicateEmails.length > 0) {
        html += `
        <div style="background:#fff3cd; color:#333; border:1px solid #ffc107; border-radius:8px; padding:0.8rem; margin-bottom:1rem; font-size:0.9rem;">
            <strong>Possible duplicate tickets.</strong> Select an email to see its tickets:<br>
            ${duplicateEmails.map(email => `
                <button type="button" data-email="${escapeHtml(email)}" onclick="filterByEmail(this.dataset.email)"
                    style="background:#ffc107; color:#333; border:none; padding:2px 10px; border-radius:10px; margin:4px 4px 0 0; font-size:0.85rem; cursor:pointer;">
                    ${escapeHtml(email)} (${counts[email]})
                </button>`).join('')}
        </div>`;
    }

    if (filtered.length === 0) {
        container.innerHTML = html + '<p style="text-align:center; color: var(--ink-faint);">No tickets match your search.</p>';
        return;
    }

    const folder = appt => {
        const names = (appt.assigned_tech_ids || []).map(id => techs.find(t => t.id === id)?.name).filter(Boolean);
        const duplicate = appt.email && counts[appt.email.toLowerCase()] > 1;
        return `
        <button type="button" class="folder-card" onclick="openTicketWorkspace(${appt.id})">
            <span class="folder-top"><strong>Ticket #${appt.id} · ${escapeHtml(appt.name)}${duplicate ? ' <span class="dup-badge">duplicate</span>' : ''}</strong> <span>${priorityBadge(appt)}${techReplied(appt) ? '<span class="replied-badge">Tech replied</span> ' : ''}${statusBadge(appt.status)}</span></span>
            <span class="folder-issue">${escapeHtml(appt.make_model || appt.device)}: ${escapeHtml(appt.issue)}</span>
            <span class="folder-meta">${names.length ? escapeHtml(names.join(', ')) : 'No students yet'} <strong>Open →</strong></span>
        </button>`;
    };

    // Sent back and not answered yet sits on top, out of its status group.
    const groups = [[needsGrade, 'Needs a grade'], [needsReply, 'Waiting for tech response'], ['review', 'Needs your check-off'], ['pending', 'In the Pool: needs students'], ['assigned', 'Assigned'], ['in_progress', 'In Progress'], ['waiting_part', 'Waiting for part'], ['completed', 'Ready for pickup'], ['picked_up', 'Picked up']];
    for (const [status, label] of groups) {
        const tickets = filtered.filter(a => typeof status === 'function' ? status(a) : a.status === status && !needsReply(a) && !needsGrade(a));
        if (tickets.length) html += `<h2 class="list-heading">${label} (${tickets.length})</h2><div class="folder-list">${tickets.map(folder).join('')}</div>`;
    }
    container.innerHTML = html;
}

// ============================================================
// MY TICKETS (Tech) — the student's tickets as folders. Opening one
// shows the Ticket Workspace, with room to log work, add parts, and
// preview the paperwork.
// ============================================================
// A small "i" next to a label: hover it (or tap it) for one sentence on
// what it means. The sentence is also its accessible name.
const infoTip = (text, align = '') =>
    `<button type="button" class="info-tip${align ? ` info-tip-${align}` : ''}" aria-label="${escapeHtml(text)}" data-tip="${escapeHtml(text)}">i</button>`;

const STATUS_TIPS = {
    pending: 'New ticket with nobody on it yet. Pick students to get it started.',
    assigned: 'Students are on it, but nobody has pressed Start Repair yet.',
    in_progress: 'The students are working on the repair.',
    waiting_part: "On hold until the customer brings in the part they're buying.",
    review: 'The students say it\'s done. The teacher checks it before it goes home.',
    completed: 'Fixed and checked off. Waiting for the customer to pick it up.',
    picked_up: 'The customer took the device home. The repair is finished.'
};

const SECTION_TIPS = {
    'Work sessions': 'Log every time you work on the device. It fills in the Service Log and the hours sheets.',
    Parts: 'Links to the parts the customer has to buy, with a QR code to give them.',
    Paperwork: 'Open and print the forms for this ticket: Help Desk Ticket, Service Log, hours sheets and the customer slip.'
};

function statusBadge(status) {
    const meta = trackStatusMeta[status];
    return `<span class="status-badge" style="--dot:${meta.color}">${meta.staffLabel || meta.label}</span>`;
}

async function viewMyTickets() {
    await loadMyTimeLogs();

    const mine = appointments.filter(a => (a.assigned_tech_ids || []).includes(currentTechId));
    const active = mine.filter(a => !isDone(a.status)).sort(priorityFirst);
    const completed = mine.filter(a => isDone(a.status));

    const folder = appt => {
        const hours = myTimeLogs
            .filter(l => l.ticket_id === appt.id)
            .reduce((sum, l) => sum + hoursBetween(l.start_time, l.end_time), 0);
        return `
        <button type="button" class="folder-card" onclick="openTicketWorkspace(${appt.id})">
            <span class="folder-top"><strong>Ticket #${appt.id} · ${escapeHtml(appt.name)}</strong> <span>${priorityBadge(appt)}${statusBadge(appt.status)}</span></span>
            <span class="folder-issue">${escapeHtml(appt.make_model || appt.device)}: ${escapeHtml(appt.issue)}</span>
            <span class="folder-meta">Your time: ${hours.toFixed(2)} hr <strong>Open →</strong></span>
        </button>`;
    };

    const container = document.getElementById('myTicketsContainer');
    if (mine.length === 0) {
        container.innerHTML = '<p style="text-align:center; color: var(--ink-faint); padding:2rem;">No tickets assigned to you yet.</p>';
    } else {
        container.innerHTML = `
            <h2 class="list-heading">Open (${active.length})</h2>
            <div class="folder-list">${active.length ? active.map(folder).join('') : '<p style="text-align:center; color: var(--ink-faint);">No active tickets right now.</p>'}</div>
            ${completed.length ? `<h2 class="list-heading">Done (${completed.length})</h2><div class="folder-list">${completed.map(folder).join('')}</div>` : ''}`;
    }

    closeModal('ticketWorkspaceModal');
    openModal('myTicketsModal');
    renderGreeting();
}

// The hello at the top of the staff page: the time of day, the tech's
// name, and what's waiting.
// " 2 customers are waiting in line." (or nothing)
function expectedNote() {
    const n = waitingInLine();
    return n ? ` ${n} customer${n === 1 ? ' is' : 's are'} waiting in line.` : '';
}

function renderGreeting() {
    const el = document.getElementById('greeting');
    if (!el || !currentRole) return;
    const hour = new Date().getHours();
    const partOfDay = hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening';
    const name = currentRole === 'tech' && currentTechName ? `, ${currentTechName}` : '';
    el.textContent = `Good ${partOfDay}${name}`;

    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
    let status;
    if (currentRole === 'tech') {
        const open = appointments.filter(a => !isDone(a.status) && (a.assigned_tech_ids || []).includes(currentTechId));
        const sentBack = open.filter(needsReply).length;
        const onParts = open.filter(a => a.status === 'waiting_part').length;
        status = (!open.length ? 'No open tickets right now.'
            : `You have ${plural(open.length, 'open ticket')}.` + (sentBack ? ` ${sentBack} came back from the admin with a note to reply to.` : '')
              + (onParts ? ` ${onParts} ${onParts === 1 ? 'is' : 'are'} waiting for a part.` : '')) + expectedNote();
    } else {
        const waiting = appointments.filter(a => a.status === 'review').length;
        const needStudents = appointments.filter(a => a.status === 'pending').length;
        const onParts = appointments.filter(a => a.status === 'waiting_part').length;
        const noReply = appointments.filter(needsReply).length;
        const replied = appointments.filter(techReplied).length;
        const ungraded = appointments.filter(needsGrade).length;
        status = [
            ungraded && `${plural(ungraded, 'picked-up repair')} ${ungraded === 1 ? 'needs' : 'need'} a grade.`,
            waiting && `${plural(waiting, 'repair')} ${waiting === 1 ? 'is' : 'are'} waiting for your check-off.`,
            noReply && `${plural(noReply, 'ticket')} ${noReply === 1 ? 'is' : 'are'} waiting for a tech's reply.`,
            replied && `${plural(replied, 'tech reply')} came back.`,
            needStudents && `${plural(needStudents, 'new ticket')} ${needStudents === 1 ? 'needs' : 'need'} students.`,
            onParts && `${plural(onParts, 'ticket')} ${onParts === 1 ? 'is' : 'are'} waiting for ${onParts === 1 ? 'a part' : 'parts'}.`
        ].filter(Boolean).concat(expectedNote().trim() || []).join(' ') || 'Nothing is waiting for you right now.';
    }
    document.getElementById('greetingLine').textContent = status;
}

let workspaceTicketId = null;
let workspaceLogs = [];
let workspaceChanges = [];
let workspaceParts = []; // ticket_parts for the open ticket, removed ones too (044)
let showRemovedParts = false; // time_log_changes for the open ticket (046, admin only)

// The lists a ticket can be opened from; "←" goes back to the one used.
const WORKSPACE_LISTS = [
    { modal: 'myTicketsModal', label: 'My Tickets', back: () => viewMyTickets() },
    { modal: 'ticketPoolModal', label: 'Ticket Pool', back: () => { populateAppointmentsModal(); openModal('ticketPoolModal'); } },
    { modal: 'manageStudentsModal', label: 'Students', back: () => openManageStudents() },
    { modal: 'classCheckView', label: 'Class Check', back: () => openClassCheck() }
];
let workspaceFrom = WORKSPACE_LISTS[0];

function leaveWorkspace() {
    closeModal('ticketWorkspaceModal');
    workspaceFrom.back();
}

// Every session on the ticket, from everyone on it, so the team sees
// what the others did (the same entries the Service Log prints).
async function openTicketWorkspace(apptId) {
    const { data, error } = await db.from('time_logs')
        .select('*')
        .eq('ticket_id', apptId)
        .order('work_date')
        .order('start_time');
    if (error) { console.error('Error loading time logs:', error); alert('Could not load this ticket.'); return; }

    if (workspaceTicketId !== apptId) showRemovedParts = false;
    workspaceTicketId = apptId;
    workspaceLogs = data;
    const { data: parts, error: partError } = await db.from('ticket_parts').select('*').eq('ticket_id', apptId).order('created_at');
    if (partError) console.error('Error loading parts:', partError);
    workspaceParts = parts || [];
    workspaceChanges = [];
    if (currentRole === 'admin') {
        const { data: changes, error: changeError } = await db.from('time_log_changes').select('*').eq('ticket_id', apptId).order('changed_at');
        if (changeError) console.error('Error loading session changes:', changeError);
        workspaceChanges = changes || [];
    }
    workspaceFrom = WORKSPACE_LISTS.find(l => document.getElementById(l.modal).style.display === 'flex') || workspaceFrom;
    WORKSPACE_LISTS.forEach(l => closeModal(l.modal));
    openModal('ticketWorkspaceModal');
    renderTicketWorkspace();
}

function isWorkspaceOpen() {
    return document.getElementById('ticketWorkspaceModal').style.display === 'flex';
}

// Admins get the same workspace with their controls added: customer
// details, choosing the students, and deleting. They log no sessions.
function renderTicketWorkspace() {
    const appt = appointments.find(a => a.id === workspaceTicketId);
    if (!appt || !isWorkspaceOpen()) return;
    const isAdmin = currentRole === 'admin';
    const techName = id => techs.find(t => t.id === id)?.name || 'Unknown';
    const team = (appt.assigned_tech_ids || []).map(techName);
    // The admin picks from every student (either class), a tech from their own class; both
    // also see whoever is on it now (so they can be taken off, and saving
    // doesn't drop a removed student from a finished ticket).
    const canPickStudents = isAdmin || !!currentSession;
    const logTimes = defaultLogTimes();
    const pickable = techs.filter(t => (isAdmin ? !t.removed_at : classRoster().includes(t)) || (appt.assigned_tech_ids || []).includes(t.id));
    const duplicate = appt.email && emailCounts()[appt.email.toLowerCase()] > 1;

    const complete = `<button class="btn btn-approve" onclick="markCompleted(${appt.id})">Approve &amp; Complete</button>`;
    const sentBack = !appt.review_note ? '' : `<span style="flex-basis:100%;"><strong>↩ Sent back by the admin:</strong> ${escapeHtml(appt.review_note)}</span>`
        + (appt.review_reply
            ? `<span style="flex-basis:100%;"><strong>${isAdmin ? 'Reply from the students' : 'Your reply'}:</strong> ${escapeHtml(appt.review_reply)}${isAdmin ? '' : ` <button class="btn btn-outline btn-chip" onclick="replyToNote(${appt.id})">Edit</button>`}</span>`
            : isAdmin ? '<span style="flex-basis:100%;"><strong class="reply-wait">Waiting for tech response.</strong></span>'
            : `<span style="flex-basis:100%;"><strong class="reply-wait">Reply to the admin before you send it for check-off.</strong> <button class="btn btn-review btn-chip" onclick="replyToNote(${appt.id})">Reply</button></span>`);
    const needPart = `<button class="btn btn-warn" onclick="waitForPart(${appt.id})">Waiting for part</button>${infoTip('Use this when the customer has to buy a part. You paste its link, and they get a QR code to buy it.')}`;
    const nextStep = {
        pending: '<span>Nobody is on this ticket yet. Pick students below to get it started.</span>',
        assigned: `<span>Ready to begin? Press Start Repair when you start working on it. If the customer has to buy a part first, press Waiting for part.</span>
                   <span class="ws-actions"><button class="btn btn-start" onclick="startProgress(${appt.id})">▶ Start Repair</button>${needPart}</span>`,
        in_progress: sentBack + (isAdmin
            ? `<span>The students are still working on it. You can check it off yourself once it's done.</span><span class="ws-actions">${complete}${needPart}</span>`
            : `<span>Finished and tested? Send it to the admin to check off. Need a part to finish? Press Waiting for part.</span>
               <span class="ws-actions"><button class="btn btn-review" onclick="requestCheckoff(${appt.id})">Ready for Check-Off</button>${needPart}</span>`),
        waiting_part: `<span>Waiting for the customer's part: <strong>${escapeHtml(appt.parts_used || 'not written down')}</strong>. When they bring it in, press Part arrived and keep repairing.</span>
                   <button class="btn btn-start" onclick="startProgress(${appt.id})">▶ Part arrived, keep repairing</button>`,
        review: isAdmin
            ? `${sentBack}<span>The students say this repair is done. Check the device, then approve it or send it back with what's left to do.</span>
               <span class="ws-actions">${complete}<button class="btn btn-warn" onclick="sendBack(${appt.id})">↩ Send Back</button></span>`
            : '<span>Waiting for the admin to check it off. If they send it back, their note will show here.</span>',
        completed: isAdmin
            ? `<span>Ready for pickup. When the customer takes it home, press Picked Up.</span>
               <button class="btn btn-approve" onclick="markPickedUp(${appt.id})">Picked Up</button>`
            : `<span>Ready for pickup. The admin marks it Picked Up when the customer takes it home.</span>`,
        picked_up: '<span>The customer picked it up. You can still print its paperwork below.</span>' + gradeHtml(appt, isAdmin)
    }[appt.status] || '';

    // Anyone on the ticket can fix or delete any session on it (046); the
    // teacher sees what each one said before and who changed it.
    const canEditSessions = isAdmin || (appt.assigned_tech_ids || []).includes(currentTechId);
    const when = l => `${new Date(l.work_date + 'T00:00:00').toLocaleDateString()} · ${formatTime12h(l.start_time)} to ${formatTime12h(l.end_time)}`;
    const change = c => `${c.action === 'delete' ? 'Deleted' : 'Edited'} by ${escapeHtml(techName(c.changed_by) || 'a student')} on ${new Date(c.changed_at).toLocaleDateString()}`;
    const history = id => workspaceChanges.filter(c => c.action === 'edit' && c.log_id === id).map(c => `
            <p class="session-change">${change(c)}. Before: ${when(c.before)}${c.before.note ? `: ${escapeHtml(c.before.note)}` : ''}</p>`).join('');
    const deleted = workspaceChanges.filter(c => c.action === 'delete');
    const removedParts = workspaceParts.filter(p => p.removed_at);
    const partRow = (p, canEdit) => `
        <div class="session${p.removed_at ? ' session-deleted' : ''}">
            <div class="session-top">
                <strong><a href="${isLink(p.url) ? escapeHtml(p.url) : '#'}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.name)}</a></strong>
                <span class="ws-actions">${p.removed_at
                    ? (canEdit ? `<button class="btn btn-outline btn-chip" onclick="restorePart(${p.id})">Bring back</button>` : '')
                    : `<button class="btn btn-primary btn-chip" onclick="previewPartSlip(${p.id})">QR Code</button>${canEdit ? `
                       <button class="btn btn-outline btn-chip" onclick="renamePart(${p.id})">Rename</button>
                       <button class="btn btn-outline btn-chip" onclick="removePart(${p.id})">Remove</button>` : ''}`}</span>
            </div>
            <p class="session-change">Added by ${escapeHtml(p.added_by ? techName(p.added_by) : 'the teacher')} on ${new Date(p.created_at).toLocaleDateString()} · ${escapeHtml(new URL(p.url).hostname.replace(/^www\./, ''))}${p.removed_at ? `. Removed by ${escapeHtml(p.removed_by ? techName(p.removed_by) : 'the teacher')} on ${new Date(p.removed_at).toLocaleDateString()}` : ''}</p>
        </div>`;
    const sessions = (workspaceLogs.length ? [...workspaceLogs].reverse().map(l => `
        <div class="session">
            <div class="session-top">
                <strong>${when(l)} (${hoursBetween(l.start_time, l.end_time).toFixed(2)} hr)${sessionBadge(l)}${history(l.id) ? ' <span class="late-badge">Edited</span>' : ''}</strong>
                ${canEditSessions ? `<button class="btn btn-outline btn-chip" onclick="openHoursForm(${l.tech_id}, ${l.id})">Edit</button>` : ''}
            </div>
            <p><strong>${escapeHtml(techName(l.tech_id))}:</strong> ${l.note ? escapeHtml(l.note) : '<em>No note</em>'}</p>${history(l.id)}
        </div>`).join('')
        : '<p class="ws-hint" style="margin:0;">No sessions yet. Your first one will show up here.</p>')
        + (deleted.length ? `<h4 class="session-deleted-title">Deleted sessions</h4>${deleted.map(c => `
        <div class="session session-deleted">
            <strong>${when(c.before)} (${hoursBetween(c.before.start_time, c.before.end_time).toFixed(2)} hr)</strong>
            <p><strong>${escapeHtml(techName(c.before.tech_id))}:</strong> ${c.before.note ? escapeHtml(c.before.note) : '<em>No note</em>'}</p>
            <p class="session-change">${change(c)}.</p>
        </div>`).join('')}` : '');

    // The ticket's sections are a menu on the left; the picked one shows
    // on the right. Re-rendering after a save keeps the same section.
    const container = document.getElementById('ticketWorkspaceContainer');
    if (container.dataset.ticket !== String(appt.id)) workspacePanel = null;
    container.dataset.ticket = appt.id;
    const panels = [];
    const section = (title, body, { count = '', open = false, action = '' } = {}) => {
        panels.push({ title, body, count, open, action });
        return '';
    };

    const top = `
        <button class="ws-back" onclick="leaveWorkspace()">← ${workspaceFrom.label}</button>
        <div class="ws-header">
            <div>
                <p class="ws-eyebrow">Ticket #${appt.id} · ${escapeHtml([appt.make_model, appt.device, OWNER_LABELS[appt.device_owner]].filter(Boolean).join(' · '))}</p>
                <h2>${escapeHtml(appt.name)}</h2>
            </div>
            <span>${priorityBadge(appt)}${statusBadge(appt.status)}${infoTip(STATUS_TIPS[appt.status], 'right')}</span>
        </div>
        <dl class="ws-facts">
            <div><dt>Problem</dt><dd>${escapeHtml(appt.issue)}</dd></div>
            <div><dt>Team</dt><dd>${escapeHtml(team.join(', ') || 'Nobody yet')}</dd></div>
        </dl>
        ${nextStep ? `<div class="ws-next">${nextStep}</div>` : ''}

        ${canPickStudents && !isDone(appt.status) ? section('Students on this ticket', `
            <p class="ws-hint">${isAdmin
                ? 'Tick everyone working on it, from either class (AM or PM). If you hand it to new students, change it here.'
                : `Tick the ${currentSession} students working on it. Untick anyone who is done with it, even whoever started it. Their logged hours stay on the ticket.`}</p>
            <div class="ws-actions" style="margin-bottom:1rem;">
                ${pickable.length ? pickable.map(t => `
                    <label class="pick-chip" data-class="${t.session || ''}"><input type="checkbox" class="assign-tech-${appt.id}" value="${t.id}" ${(appt.assigned_tech_ids || []).includes(t.id) ? 'checked' : ''}> ${escapeHtml(t.name)}${isAdmin ? ` ${classTag(t.session)}` : ''}</label>`).join('')
                    : '<span class="ws-hint">No students added yet. Add them under Manage Students.</span>'}
            </div>
            <button class="btn btn-primary" id="saveStudents-${appt.id}" onclick="updateTicketAssignment(${appt.id})">Save Students</button>`,
            { count: team.length ? `${team.length} on it` : 'Nobody yet', open: isAdmin && appt.status === 'pending',
              action: isAdmin ? ['AM', 'PM'].map(c => `<button type="button" class="btn btn-outline btn-sm class-filter class-${c.toLowerCase()}" aria-pressed="false" onclick="filterPickClass(this, '${c}')">${c}</button>`).join(' ') : '' }) : ''}

        ${section('Work sessions', `${!isAdmin && !isDone(appt.status) ? `
            <p class="ws-hint">Log every time you work on the device. It goes on the Service Log and the Hours sheet.</p>
            <div class="ws-fields">
                <label>Date <input type="date" id="logDate-${appt.id}" max="${todayDateStr()}" required></label>
                <label>Start time <select id="logStart-${appt.id}">${quarterHourOptions(logTimes[0])}</select></label>
                <label>End time <select id="logEnd-${appt.id}">${quarterHourOptions(logTimes[1])}</select></label>
            </div>
            <p class="ws-hint">Pick the day you did the work, then the times during your class. Example: you worked from ${currentSession === 'AM' ? '8:15 to 9:00, so pick 8:15 AM and 9:00 AM' : '1:15 to 2:00, so pick 1:15 PM and 2:00 PM'}. Forgot to log a day? Pick that date. It shows "Logged later" for your teacher.</p>
            <label>What did you do?
                <textarea id="logNote-${appt.id}" rows="3" placeholder="Example: Took off the back panel and tested the battery. It only holds 40% charge. Next: the customer orders a new battery."></textarea>
            </label>
            <button class="btn btn-primary" onclick="logTime(${appt.id})">Save Session</button>
            <h4 class="session-list-title">Sessions so far</h4>` : ''}
            ${sessions}`, { action: `<button class="btn btn-outline btn-sm" onclick="previewServiceLog(${appt.id})">Service Log</button>
                <button class="btn btn-outline btn-sm" onclick="previewHoursSheets(${appt.id}, 'repair')">Hours: Repair Work</button>`, count: `${workspaceLogs.length} session${workspaceLogs.length === 1 ? '' : 's'} · ${workspaceLogs.reduce((sum, l) => sum + hoursBetween(l.start_time, l.end_time), 0).toFixed(2)} hr` })}

        ${section('Parts', `${canEditSessions ? `
            <p class="ws-hint">Paste the link to the part the customer has to buy. The name fills in from the link: check it. Then open the QR code so the customer knows exactly what to buy.</p>
            <div class="ws-fields">
                <label>Part link <input type="url" id="partLink-${appt.id}" placeholder="https://www.amazon.com/..." oninput="fillPartName(${appt.id})"></label>
                <label>Part name <input type="text" id="partName-${appt.id}" maxlength="300" placeholder="Type the part name"></label>
            </div>
            <button class="btn btn-primary" onclick="addPartFromForm(${appt.id})">Add Part</button>
            <h4 class="session-list-title">Parts on this ticket</h4>` : ''}
            ${activeParts().map(p => partRow(p, canEditSessions)).join('') || '<p class="ws-hint" style="margin:0;">No parts yet.</p>'}
            ${removedParts.length ? `<button class="btn btn-outline btn-chip parts-removed-toggle" onclick="showRemovedParts = !showRemovedParts; renderTicketWorkspace()">${showRemovedParts ? 'Hide' : 'Show'} removed parts (${removedParts.length})</button>
            ${showRemovedParts ? removedParts.map(p => partRow(p, canEditSessions)).join('') : ''}` : ''}`,
            { count: activeParts().length ? `${activeParts().length} part${activeParts().length === 1 ? '' : 's'}` : 'None yet' })}

        ${section('Paperwork', `
            <p class="ws-hint">Open a form to check what's on it, then print it.</p>
            ${paperworkButtons(appt.id)}`, { count: 'Print forms' })}

        ${section('Ticket details', `
            <dl class="ws-facts">
                ${appt.tracking_code ? `<div><dt>Tracking code</dt><dd><strong>${appt.tracking_code}</strong>
                    <button class="btn btn-outline btn-chip" onclick="copyText('${appt.tracking_code}', this)">Copy</button></dd></div>` : ''}
                <div><dt>Owner</dt><dd>${OWNER_LABELS[appt.device_owner] || 'Not recorded'}</dd></div>
                ${appt.serial_tag ? `<div><dt>Serial tag</dt><dd>${escapeHtml(appt.serial_tag)}</dd></div>` : ''}
                ${appt.computer_password ? `<div><dt>Computer password</dt><dd>${escapeHtml(appt.computer_password)}</dd></div>` : ''}
                ${appt.class_name || appt.room_number ? `<div><dt>Class and room</dt><dd>${escapeHtml([appt.class_name, appt.room_number && `Room ${appt.room_number}`].filter(Boolean).join(' · '))}</dd></div>` : ''}
                ${appt.teacher_name ? `<div><dt>Teacher</dt><dd>${escapeHtml(appt.teacher_name)}</dd></div>` : ''}
                ${isAdmin ? `
                <div><dt>Contact number</dt><dd>${escapeHtml(appt.contact_number || 'None given')}</dd></div>
                <div><dt>Customer email</dt><dd>${escapeHtml(appt.email || 'None given')}${duplicate ? ' <span class="dup-badge">has other tickets</span>' : ''}</dd></div>
                <div><dt>Created</dt><dd>${new Date(appt.created_at).toLocaleDateString()}${appt.created_by ? ` by ${escapeHtml(appt.created_by)}` : ''}</dd></div>` : ''}
            </dl>
            ${canEditDetails(appt) ? `<button class="btn btn-outline" onclick="openEditTicket(${appt.id})">Edit Details</button>` : ''}`, { count: appt.tracking_code || '' })}

        ${isAdmin ? section('Delete ticket', `
            <p class="ws-hint">Takes it out of the pool. You can bring it back from the Deleted filter.</p>
            <button class="btn btn-danger" onclick="deleteAppointment(${appt.id})">Delete Ticket</button>`) : ''}`;

    // Opens on what needs doing: a section marked open, else logging work.
    if (!panels.some(p => p.title === workspacePanel)) {
        workspacePanel = (panels.find(p => p.open) || panels.find(p => p.title === 'Work sessions') || panels[0])?.title;
    }
    container.innerHTML = top + `
        <div class="ws-layout">
            <nav class="ws-nav" aria-label="Ticket sections">
                ${panels.map(p => `
                <button type="button" class="ws-nav-item" data-panel="${escapeHtml(p.title)}"${p.title === workspacePanel ? ' aria-current="true"' : ''} onclick="showWsPanel(this.dataset.panel)">
                    <span>${p.title}</span>${p.count ? `<small>${p.count}</small>` : ''}
                </button>`).join('')}
            </nav>
            <div class="ws-pages">
                ${panels.map(p => `
                <section class="ws-card" data-panel="${escapeHtml(p.title)}"${p.title === workspacePanel ? '' : ' hidden'}>
                    <h3>${p.title}${SECTION_TIPS[p.title] ? infoTip(SECTION_TIPS[p.title]) : ''}${p.action ? `<span class="ws-card-action">${p.action}</span>` : ''}</h3>
                    <div class="ws-body">${p.body}</div>
                </section>`).join('')}
            </div>
        </div>`;
    showWsPanel(workspacePanel);
}

let workspacePanel = null;

function showWsPanel(title) {
    workspacePanel = title;
    document.querySelectorAll('#ticketWorkspaceContainer [data-panel]').forEach(el => {
        if (el.tagName === 'BUTTON') el.toggleAttribute('aria-current', el.dataset.panel === title);
        else el.hidden = el.dataset.panel !== title;
    });
    // Phones: the menu is a row you swipe, so bring the picked one into view.
    const nav = document.querySelector('#ticketWorkspaceContainer .ws-nav');
    const current = nav?.querySelector('[aria-current]');
    if (current && nav.scrollWidth > nav.clientWidth) {
        nav.scrollLeft += current.getBoundingClientRect().left - nav.getBoundingClientRect().left;
    }
}

// ============================================================
// TIME TRACKING — hours a tech logs per ticket, per day. Feeds both
// the "Log time worked" control on each ticket and the "My Hours" tab
// they use to transfer entries onto the school's paper time sheet.
// ============================================================
async function loadMyTimeLogs() {
    if (!currentTechId) { myTimeLogs = []; return; }

    const { data, error } = await db.from('time_logs')
        .select('*')
        .eq('tech_id', currentTechId)
        .order('work_date', { ascending: false })
        .order('created_at', { ascending: false });

    if (error) { console.error('Error loading time logs:', error); return; }
    myTimeLogs = data || [];
}

// "YYYY-MM-DD" in local time (toISOString alone is UTC, a day ahead after 8 PM).
function todayDateStr(day = new Date()) {
    return new Date(day - day.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

// start/end come from <input type="time"> as "HH:MM" (24h) — the same
// format Postgres' `time` column round-trips, so no conversion on the way in.
function hoursBetween(startTime, endTime) {
    const [sh, sm] = startTime.split(':').map(Number);
    const [eh, em] = endTime.split(':').map(Number);
    return ((eh * 60 + em) - (sh * 60 + sm)) / 60;
}

// Sessions are logged today, in quarter hours, inside the student's class
// (AM 7:30–10:30, PM 11:30–2:15). The database checks the same (017, 032),
// plus that a session doesn't end in the future. Sessions may overlap.
const CLASS_HOURS = { AM: ['07:30', '10:30'], PM: ['11:30', '14:15'] }; // nothing past 2:15 PM

const BELL = { AM: '07:45', PM: '11:45' };
const toMinutes = time => time.split(':').reduce((h, m) => h * 60 + Number(m));
const toHHMM = minutes => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

function quarterHourOptions(selected = '') {
    const [from, to] = (CLASS_HOURS[currentSession] || ['06:00', '18:00']).map(toMinutes);
    return '<option value="">Choose a time</option>' +
        Array.from({ length: (to - from) / 15 + 1 }, (_, i) => {
            const value = toHHMM(from + i * 15);
            return `<option value="${value}"${value === selected ? ' selected' : ''}>${formatTime12h(value)}</option>`;
        }).join('');
}

// The usual session: from the bell (or where your last session today
// ended) to now, rounded down to the quarter hour. Outside class, the
// end is left for the student to pick.
function defaultLogTimes() {
    if (!CLASS_HOURS[currentSession]) return ['', ''];
    const today = todayDateStr();
    const ends = [...myTimeLogs, ...workspaceLogs]
        .filter(l => l.tech_id === currentTechId && l.work_date === today).map(l => l.end_time.slice(0, 5)).sort();
    const start = ends.at(-1) || BELL[currentSession];
    const now = new Date();
    const end = toHHMM(now.getHours() * 60 + Math.floor(now.getMinutes() / 15) * 15);
    return [start, toMinutes(end) > toMinutes(start) && toMinutes(end) <= toMinutes(CLASS_HOURS[currentSession][1]) ? end : ''];
}

// "Edited by teacher", or "Logged later" when a student saved it on a
// later day than the work (043 lets them pick a past date).
const sessionBadge = l => l.edited_by_teacher_at ? ' <span class="teacher-badge">Edited by teacher</span>'
    : l.created_at && todayDateStr(new Date(l.created_at)) > l.work_date ? ' <span class="late-badge">Logged later</span>' : '';

function formatTime12h(timeStr) {
    const [h, m] = timeStr.split(':').map(Number);
    const period = h >= 12 ? 'PM' : 'AM';
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, '0')} ${period}`;
}

async function logTime(ticketId) {
    const startField = document.getElementById(`logStart-${ticketId}`);
    const endField = document.getElementById(`logEnd-${ticketId}`);
    const workDate = document.getElementById(`logDate-${ticketId}`).value;
    const startTime = startField.value;
    const endTime = endField.value;

    if (!workDate) { alert('Pick the date you did the work.'); return; }
    if (workDate > todayDateStr()) { alert('Pick a date up to today.'); return; }
    if (!startTime || !endTime) { alert('Please enter the time you started and finished.'); return; }
    if (hoursBetween(startTime, endTime) <= 0) { alert('End time must be after start time.'); return; }

    const { error } = await db.from('time_logs').insert({
        ticket_id: ticketId,
        tech_id: currentTechId,
        work_date: workDate,
        start_time: startTime,
        end_time: endTime,
        note: document.getElementById(`logNote-${ticketId}`).value.trim() || null
    });

    // The database's checks (043: up to today, during class) explain themselves.
    if (error) { console.error('Error logging time:', error); alert(error.code === 'P0001' ? error.message : 'Failed to log time.'); return; }

    await openTicketWorkspace(ticketId);
}

async function openMyHours() {
    await loadMyTimeLogs();
    renderMyHours();
    openModal('myHoursModal');
}

function renderMyHours() {
    const container = document.getElementById('myHoursContainer');
    if (!container) return;

    if (myTimeLogs.length === 0) {
        container.innerHTML = '<p style="text-align:center; color: var(--ink-faint); padding:2rem;">No hours logged yet.</p>';
        return;
    }

    const total = myTimeLogs.reduce((sum, l) => sum + hoursBetween(l.start_time, l.end_time), 0);

    const rows = myTimeLogs.map(l => {
        const ticket = appointments.find(a => a.id === l.ticket_id);
        const label = ticket ? `${ticket.name} - ${ticket.device}` : 'Deleted ticket';
        return `
            <tr>
                <td style="padding:0.4rem; border-bottom:1px solid #eee;">${new Date(l.work_date + 'T00:00:00').toLocaleDateString()}</td>
                <td style="padding:0.4rem; border-bottom:1px solid #eee;">${label}</td>
                <td style="padding:0.4rem; border-bottom:1px solid #eee; white-space:nowrap;">${formatTime12h(l.start_time)} – ${formatTime12h(l.end_time)}${sessionBadge(l)}</td>
                <td style="padding:0.4rem; border-bottom:1px solid #eee; text-align:right;">${hoursBetween(l.start_time, l.end_time).toFixed(2)}</td>
            </tr>`;
    }).join('');

    container.innerHTML = `
        <p style="font-size:0.9rem; color: var(--ink-soft); margin-bottom:1rem;">Use this to fill in your paper time sheet.</p>
        <table style="width:100%; border-collapse:collapse;">
            <thead>
                <tr style="text-align:left; border-bottom:2px solid #001f3f;">
                    <th style="padding:0.4rem;">Date</th>
                    <th style="padding:0.4rem;">Ticket</th>
                    <th style="padding:0.4rem;">Time</th>
                    <th style="padding:0.4rem; text-align:right;">Hours</th>
                </tr>
            </thead>
            <tbody>${rows}</tbody>
            <tfoot>
                <tr style="font-weight:bold; border-top:2px solid #001f3f;">
                    <td style="padding:0.4rem;" colspan="3">Total</td>
                    <td style="padding:0.4rem; text-align:right;">${total.toFixed(2)}</td>
                </tr>
            </tfoot>
        </table>
    `;
}

// ============================================================
// CUSTOMER SLIP — a half page the customer keeps: ticket number,
// tracking code and a QR code that opens their tracker
// (btrepairlabs.com/?code=…). Phones go away during school, so this
// paper is how most customers will check on a repair.
// ============================================================
const trackLink = code => `https://btrepairlabs.com/?code=${encodeURIComponent(code)}`;

function previewCustomerSlip(apptId) {
    const appt = appointments.find(a => a.id === apptId);
    const sheets = openPaperPreview(`Customer Slip · Ticket #${appt.id}`,
        'Give this to the customer when they drop off the device. The QR code opens their repair tracker.', PRINT_BUTTON);
    sheets.innerHTML = customerSlipHtml(appt);
    fitPaperPreview();
}

function customerSlipHtml(appt) {
    const qr = qrcode(0, 'M');
    qr.addData(trackLink(appt.tracking_code));
    qr.make();
    return `
    <div class="print-sheet customer-slip">
        <div class="slip-text">
            <p class="slip-eyebrow">BarryTech Repair Lab · Room C220</p>
            <h1>Keep this paper</h1>
            <p>Ticket <strong>#${appt.id}</strong> · ${escapeHtml([appt.make_model, appt.device].filter(Boolean).join(' · '))}</p>
            <p class="slip-label">Tracking code</p>
            <p class="slip-code">${escapeHtml(appt.tracking_code)}</p>
            <p>Scan the code, or go to <strong>btrepairlabs.com</strong> and enter it under Track Repair, to see where your repair is.</p>
            <p>Pick it up in Room C220 (center wing, next to Joe's Store) during class: 7:45–10:20 AM or 11:45 AM–2:20 PM. Bring this slip.</p>
        </div>
        <div class="slip-qr">${qr.createSvgTag({ cellSize: 5, margin: 0, scalable: true })}</div>
    </div>`;
}

// ============================================================
// PRINTABLE FORMS — the paper Service Log and Customer Slip
// (printed from the page) and the Help Desk Ticket (the school's own
// .docx file, filled in the browser).
// Tickets and time logs are staff-only in the database (008), so these
// only fill in for a logged-in admin or tech. Each form opens in the
// Paper Preview first: the Service Log as HTML (printed by copying it
// into #printArea, the only thing shown when printing) and the Help
// Desk Ticket as the real .docx, drawn by docx-preview.
// ============================================================
function escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text ?? '';
    return div.innerHTML;
}

function paperworkButtons(apptId) {
    return `
        <div class="ws-actions" style="margin:0.4rem 0;">
            <button class="btn btn-outline btn-sm" onclick="previewCustomerSlip(${apptId})">Customer Slip</button>
            <button class="btn btn-outline btn-sm" onclick="previewHelpDesk(${apptId})">Help Desk Ticket</button>
            <button class="btn btn-outline btn-sm" onclick="previewServiceLog(${apptId})">Service Log</button>
            <button class="btn btn-outline btn-sm" onclick="previewHoursSheets(${apptId}, 'creation')">Hours: Ticket Creation</button>
            <button class="btn btn-outline btn-sm" onclick="previewHoursSheets(${apptId}, 'repair')">Hours: Repair Work</button>
        </div>`;
}

function openPaperPreview(title, note, actionsHtml) {
    paperShowing = null;
    document.getElementById('paperPreviewTitle').textContent = title;
    document.getElementById('paperPreviewNote').textContent = note;
    document.getElementById('paperPreviewActions').innerHTML = actionsHtml;
    openModal('paperPreviewModal');
    return document.getElementById('paperPreviewSheets');
}

// The sheets are letter width; shrink them to fit the preview.
function fitPaperPreview() {
    const box = document.getElementById('paperPreviewSheets');
    const room = box.clientWidth - 32;
    box.querySelectorAll('.print-sheet, section.docx').forEach(page => {
        page.style.zoom = '';
        page.style.zoom = Math.min(1, room / page.offsetWidth);
    });
}

async function previewServiceLog(apptId) {
    const appt = appointments.find(a => a.id === apptId);
    const { data: logs, error } = await db.from('time_logs')
        .select('*')
        .eq('ticket_id', apptId)
        .order('work_date')
        .order('start_time');
    if (error) { console.error('Error loading time logs:', error); alert('Could not load the time logged on this ticket.'); return; }

    const studentNames = (appt.assigned_tech_ids || []).map(fullName).filter(Boolean);
    const sheets = openPaperPreview(`Service Log · Ticket #${appt.id}`,
        'Each work session with a note fills a dated row. Write the date completed and accessories by hand.',
        PRINT_BUTTON);
    sheets.innerHTML = serviceLogHtml(appt, logs, studentNames, fullName);
    fitPaperPreview();
}

// The school's Word forms render as HTML with docx-preview, one section
// per page, so they preview and print like the Service Log.
async function renderDocxPages(blobs, container, pageClass) {
    container.innerHTML = '';
    for (const blob of blobs) {
        const page = document.createElement('div');
        container.append(page);
        await docx.renderAsync(blob, page, null, { inWrapper: false, ignoreLastRenderedPageBreak: true });
        if (pageClass) page.querySelectorAll('section.docx').forEach(s => s.classList.add(pageClass));
        // The forms are set in Times New Roman. A computer without it would use a
        // much wider font and push the filled-in lines around, so fall back to
        // Tinos (same letter widths, loaded in staff.html).
        page.querySelectorAll('style').forEach(s => {
            s.textContent = s.textContent.replaceAll("'Times New Roman'", "'Times New Roman', Tinos, serif");
        });
        // A header picture placed above the page edge (a form's logo)
        // gets cut off here, though Word shows it whole: move it down onto the page.
        page.querySelectorAll('section.docx img').forEach(img => {
            const above = img.closest('section').getBoundingClientRect().top - img.getBoundingClientRect().top + 4; // 4px gap
            if (above > 0) img.style.top = `calc(${img.style.top || '0px'} + ${above / (img.getBoundingClientRect().height / img.offsetHeight)}px)`;
        });
    }
    await document.fonts.ready; // measure the filled lines in the font that prints
    fitFilledValues(container);
    fitPaperPreview();
}

const PRINT_BUTTON = '<button class="btn btn-primary" onclick="printPaperPreview()">Print</button>';

// The WBL Hours sheets: a picture of the school's blank form with the
// values written on top of its lines, so nothing on the form can move.
async function previewHoursSheets(apptId, kind) {
    const pages = await buildHoursSheets(apptId, kind);
    if (!pages) return;

    const label = kind === 'creation' ? 'Ticket Creation' : 'Repair Work';
    const note = kind === 'creation'
        ? 'Credits 30 minutes to the students on the ticket when it was created.'
        : 'Each logged session fills a date line. A new team or a sixth session starts another sheet.';
    const sheets = openPaperPreview(`Hours: ${label} · Ticket #${apptId}`, note, PRINT_BUTTON);
    sheets.innerHTML = pages.map(values => `<div><section class="docx hours-form"><img src="forms/wbl-hours.png" alt="">${
        Object.entries(values).filter(([key, v]) => v && HOURS_LINES[key]).map(([key, v]) => {
            const [x1, x2, y, size = 12] = HOURS_LINES[key];
            return `<span style="left:${x1}in; width:${x2 - x1}in; top:${y}in; font-size:${size}pt;">${escapeHtml(v)}</span>`;
        }).join('')}</section></div>`).join('');
    await document.fonts.ready;
    // A value too long for its line shrinks until it fits.
    sheets.querySelectorAll('.hours-form span').forEach(span => {
        for (let pt = parseFloat(span.style.fontSize); span.scrollWidth > span.clientWidth && pt > 6; pt -= .5) span.style.fontSize = `${pt}pt`;
    });
    fitPaperPreview();
}

// Where each blank line is on forms/wbl-hours.png, in inches from the top
// left: [start, end, line height, font size in pt (12 if left out)].
// The picture is the school's blank WBL Hours form saved as a PDF by Word,
// at 200 dpi; the lines were measured from it.
const HOURS_LINES = {
    DEVICE: [3.59, 7.2, 3.005, 20],
    AM: [2.155, 2.745, 4.945], PM: [3.19, 3.86, 4.945],
    NAME1: [2.62, 5.125, 5.52], NAME2: [5.33, 7.835, 5.52],
    NAME3: [2.625, 5.125, 5.9], NAME4: [5.33, 7.835, 5.9],
    NAME5: [2.625, 5.125, 6.285], NAME6: [5.29, 7.875, 6.285],
    ...Object.fromEntries([[1.52, 6.86], [1.555, 7.435], [1.715, 8.01], [1.62, 8.585], [1.55, 9.16]].flatMap(([x, y], i) => [
        [`DATE${i + 1}`, [x, 3.12, y]], [`START${i + 1}`, [4.445, 5.535, y]], [`END${i + 1}`, [6.57, 7.66, y]]]))
};

// A filled value travels through the .docx between invisible markers:
// ⁠ blank ⁡ value ⁠. fitFilledValues finds them once the form
// is on screen.
const markField = (value, blank = '') => `⁠${blank}⁡${escapeHtml(value)}⁠`;

// Keeps every filled value in its place: a value with a blank sits on top
// of it (the blank keeps its width), one without stays on its line, and the
// text shrinks until it fits, so nothing after it moves.
function fitFilledValues(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) if (walker.currentNode.data.includes('⁠')) nodes.push(walker.currentNode);
    for (const node of nodes) {
        const [before, blank, value, after] = node.data.split(/[⁠⁡]/);
        const box = document.createElement('span');
        const text = document.createElement('span');
        text.textContent = value;
        node.replaceWith(before, box, after);
        const line = box.closest('p') || box.parentElement;
        const oneLine = line.offsetHeight;
        // The preview's own style sets spans in a paragraph to 12pt; take the run's size instead.
        box.style.fontSize = text.style.fontSize = 'inherit';
        if (blank) {
            box.textContent = blank;
            // One piece, its line still showing under the value. (Not
            // inline-block: Chrome doesn't scale those under the preview's zoom.)
            box.style.cssText += 'position: relative; white-space: nowrap;';
            text.style.cssText += 'position: absolute; left: 0; top: 0; white-space: nowrap; text-indent: 0;'; // the line's first-line indent would push it right
        }
        box.append(text);
        const fits = () => blank ? text.offsetWidth <= box.offsetWidth : line.offsetHeight <= oneLine;
        const full = parseFloat(getComputedStyle(text).fontSize);
        let size = full;
        // ponytail: 6px is the floor; a value too long even at that size still spills
        while (!fits() && size > 6) text.style.fontSize = `${size -= .5}px`;
        if (blank) text.style.top = `${(full - size) * .8}px`; // smaller text drops back onto the line
    }
}

// 'creation': one 30-minute session starting when the ticket was created,
// credited to everyone on the ticket at creation. 'repair': every logged
// session, grouped by who was on the ticket when it was logged, so a
// handoff to other students starts new sheets (see 013_hours_teams.sql).
async function buildHoursSheets(apptId, kind) {
    const appt = appointments.find(a => a.id === apptId);
    const teamNames = ids => (ids || []).map(fullName).filter(Boolean);
    const teamSessions = ids => new Set((ids || []).map(id => techs.find(t => t.id === id)?.session || 'PM'));
    let teams;

    if (kind === 'creation') {
        const start = new Date(appt.created_at);
        start.setMinutes(start.getMinutes() - start.getMinutes() % 15, 0, 0); // 1:19 counts as 1:15
        const end = new Date(start.getTime() + 30 * 60 * 1000);
        const hhmm = d => `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
        teams = [{
            names: teamNames(appt.creation_tech_ids),
            classes: teamSessions(appt.creation_tech_ids),
            sessions: [{ date: start.toLocaleDateString(), start: formatTime12h(hhmm(start)), end: formatTime12h(hhmm(end)) }]
        }];
    } else {
        const { data: logs, error } = await db.from('time_logs')
            .select('work_date, start_time, end_time, team_tech_ids')
            .eq('ticket_id', apptId)
            .order('work_date')
            .order('start_time');
        if (error) { console.error('Error loading time logs:', error); alert('Could not load the time logged on this ticket.'); return; }
        if (!logs.length) { alert('No time has been logged on this ticket yet.', 'info'); return; }

        const byTeam = new Map();
        for (const l of logs) {
            const key = [...(l.team_tech_ids || [])].sort((a, b) => a - b).join(',');
            if (!byTeam.has(key)) byTeam.set(key, { names: teamNames(l.team_tech_ids), classes: teamSessions(l.team_tech_ids), sessions: new Map() });
            // Students who worked a session together each log it; list it once.
            byTeam.get(key).sessions.set(`${l.work_date} ${l.start_time} ${l.end_time}`, {
                date: new Date(l.work_date + 'T00:00:00').toLocaleDateString(),
                start: formatTime12h(l.start_time),
                end: formatTime12h(l.end_time)
            });
        }
        teams = [...byTeam.values()].map(t => ({ ...t, sessions: [...t.sessions.values()] }));
    }

    // The form has five date lines, so more sessions go on another sheet.
    const sheets = teams.flatMap(t => Array.from({ length: Math.ceil(t.sessions.length / 5) },
        (_, i) => ({ ...t, sessions: t.sessions.slice(i * 5, i * 5 + 5) })));

    return sheets.map(sheet => {
        // The ticket number only goes on the creation sheet; repair sheets name the device.
        const values = { DEVICE: kind === 'creation' ? `Ticket #${appt.id}` : appt.make_model || appt.device, AM: sheet.classes.has('AM') ? '✔' : '', PM: sheet.classes.has('PM') ? '✔' : '' };
        // ponytail: the form has 6 name lines; a 7th student on one team is left off
        sheet.names.slice(0, 6).forEach((name, j) => { values[`NAME${j + 1}`] = name; });
        sheet.sessions.forEach((s, j) => {
            values[`DATE${j + 1}`] = s.date;
            values[`START${j + 1}`] = s.start;
            values[`END${j + 1}`] = s.end;
        });

        return values;
    });
}

function printPaperPreview() {
    if (paperShowing === `helpdesk-${helpDeskDue}`) helpDeskDue = null;
    const area = document.getElementById('printArea');
    const previews = [...document.querySelectorAll('#paperPreviewSheets :is(.print-sheet, section.docx)')];
    area.innerHTML = document.getElementById('paperPreviewSheets').innerHTML;
    // A page longer than letter paper (8.5 x 11in at 96px an inch; on screen
    // each sheet already includes its margins) prints scaled down to fit
    // instead of cut off.
    area.querySelectorAll('.print-sheet, section.docx').forEach((page, i) => {
        previews[i].style.zoom = '';
        page.style.zoom = Math.min(1, 816 / previews[i].offsetWidth, 1056 / previews[i].offsetHeight);
    });
    fitPaperPreview();
    window.addEventListener('afterprint', () => { area.innerHTML = ''; }, { once: true });
    window.print();
}

// The school's Help Desk Ticket with {{KEY}} after each label (see
// scripts/make-help-desk-template.py). Signatures stay blank for the customer.
const HELP_DESK_TEMPLATE = 'forms/help-desk-template.docx?v=2';

async function previewHelpDesk(apptId) {
    const appt = appointments.find(a => a.id === apptId);
    const response = await fetch(HELP_DESK_TEMPLATE);
    if (!response.ok) { alert('Could not load the Help Desk Ticket.'); return; }
    const zip = await JSZip.loadAsync(await response.arrayBuffer());
    const values = {
        INTAKE: `#${appt.id}`,
        CUSTOMER: appt.name,
        CONTACT: appt.contact_number,
        CLASS: appt.class_name,
        ROOM: appt.room_number,
        MODEL: [appt.make_model, appt.device && `(${[appt.device, OWNER_LABELS[appt.device_owner]].filter(Boolean).join(' · ')})`].filter(Boolean).join(' '),
        SERIAL: appt.serial_tag,
        PASSWORD: appt.computer_password,
        PROBLEM: (appt.issue || '').replace(/\s+/g, ' '),
        TECH: techs.find(t => t.name === appt.created_by)?.full_name || appt.created_by,
        DATE: new Date(appt.created_at).toLocaleDateString()
    };
    const xml = (await zip.file('word/document.xml').async('string'))
        .replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ? markField(values[key]) : '');
    zip.file('word/document.xml', xml);

    const sheets = openPaperPreview(`Help Desk Ticket · Ticket #${appt.id}`,
        'Print this when the device comes in and have the customer sign both pages.', PRINT_BUTTON);
    paperShowing = `helpdesk-${appt.id}`;
    // Tighter spacing so each page fits one sheet (styles.css, .help-desk).
    await renderDocxPages([await zip.generateAsync({ type: 'blob' })], sheets, 'help-desk');
}

function serviceLogHtml(appt, logs, studentNames, techName) {
    const session = id => techs.find(t => t.id === id)?.session || 'PM';
    const amPm = id => session(id) === 'AM' ? '<span class="circled">AM</span> or PM' : 'AM or <span class="circled">PM</span>';
    const rows = logs.filter(l => l.note).map(l => `
        <tr>
            <th>${new Date(l.work_date + 'T00:00:00').toLocaleDateString()}<br>${amPm(l.tech_id)}</th>
            <td><strong>${escapeHtml(techName(l.tech_id))}:</strong> ${escapeHtml(l.note)}</td>
        </tr>`);
    while (rows.length < 7) rows.push('<tr class="blank-row"><th>Date<br>AM or PM</th><td></td></tr>');

    return `
    <div class="print-sheet service-log">
        <h1>SERVICE-LOG</h1>
        <table>
            <tr><th>Start date</th><td>${new Date(appt.created_at).toLocaleDateString()}</td></tr>
            <tr><th>Intake #</th><td>Ticket #${appt.id}${appt.tracking_code ? ` &nbsp;·&nbsp; Tracking code: ${escapeHtml(appt.tracking_code)}` : ''}</td></tr>
            <tr><th>Model of computer</th><td>${escapeHtml(appt.make_model || appt.device)}</td></tr>
            <tr><th>Serial Number</th><td>${escapeHtml(appt.serial_tag || '')}</td></tr>
            <tr><th>Description of problem</th><td>${escapeHtml(appt.issue)}</td></tr>
            <tr><th>Date completed</th><td></td></tr>
            <tr><th>Tech Names</th><td>${escapeHtml(studentNames.join(', '))}</td></tr>
            <tr><th>Customer accessories</th><td></td></tr>
            <tr>
                <th>NOTES</th>
                <td class="instructions">To receive additional credit:<br>Please circle whether the notes are coming from AM or PM.<br>Enter Date of note.<br>Enter your name of who worked on device<br>Your notes should include work done and what needs to be done.</td>
            </tr>
            ${rows.join('')}
        </table>
    </div>`;
}

// ============================================================
// MODAL HELPERS
// ============================================================
// Popups: focus moves in when one opens and back when it closes; Escape
// closes the top one and Tab stays inside it.
let modalOpener = null;
const FOCUSABLE = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
const openModals = () => [...document.querySelectorAll('.modal')].filter(m => m.style.display === 'flex');

function openModal(id) {
    if (document.getElementById(id).classList.contains('staff-view')) { showView(id); return; }
    modalOpener = document.activeElement;
    const modal = document.getElementById(id);
    modal.style.display = 'flex';
    if (id === 'updateStatsModal') populateStatsModal();
    if (id === 'reviewModal') updateReviewTags();
    // Not during the Workflow Guide (its arrow keys ignore typing), and on
    // touch screens only the close button, so the keyboard doesn't pop up.
    if (document.getElementById('guideLayer')?.hidden === false) return;
    const fields = [...modal.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && el.offsetParent);
    const touch = matchMedia('(pointer: coarse)').matches;
    (touch ? fields[0] : fields.find(el => !el.classList.contains('close-btn')) || fields[0])?.focus({ preventScroll: true });
}

function closeModal(id) {
    if (id === 'askModal' && askResolve) return answerAsk(false); // closed without saving
    if (id === 'noticeModal' && noticeAnswer) return noticeAnswer(null); // Escape or a click outside
    if (id === 'ticketCreatedModal' && helpDeskDue) return; // print the Help Desk Ticket first
    if (id === 'ticketCreatedModal') createdShowing = null;
    const modal = document.getElementById(id);
    const hadFocus = modal.contains(document.activeElement);
    modal.style.display = 'none';
    if (hadFocus) modalOpener?.focus?.({ preventScroll: true });
    if (id === 'paperPreviewModal' && createdShowing) { showCreatedPrintState(); openModal('ticketCreatedModal'); }
}

document.addEventListener('keydown', e => {
    const top = openModals().at(-1);
    if (!top) return;
    if (e.key === 'Escape' && !document.getElementById('guideLayer')?.offsetParent) closeModal(top.id);
    if (e.key === 'Tab') {
        const fields = [...top.querySelectorAll(FOCUSABLE)].filter(el => !el.disabled && el.offsetParent);
        if (!fields.length) { e.preventDefault(); return; } // e.g. a message whose OK is still locked
        const [first, last] = [fields[0], fields.at(-1)];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    }
});

// Staff page sections (staff.html): one shows at a time under the tabs,
// and an open ticket takes the tabs' place.
function showView(id) {
    document.querySelectorAll('.staff-view').forEach(v => v.style.display = v.id === id ? 'flex' : 'none');
    document.querySelectorAll('.staff-tab').forEach(t => t.setAttribute('aria-selected', t.dataset.view === id));
    document.querySelectorAll('.staff-bar, .greeting').forEach(t => t.hidden = id === 'ticketWorkspaceModal');
}

// Where each role lands: a tech's tickets, or the admin's Ticket Pool.
function showHomeView() {
    if (currentRole === 'tech') return viewMyTickets();
    if (currentRole === 'admin') { populateAppointmentsModal(); showView('ticketPoolModal'); }
}

window.onclick = function(event) {
    if (event.target.classList.contains('modal')) closeModal(event.target.id);
}

// QUESTIONS: the site's own stand-in for confirm(), in the site's look, on
// both pages. The action button unlocks after 2 seconds so people read the
// question first; Cancel works right away. Questions wait their turn. The
// box is built the first time it's needed. (alert() is a sliding note below.)
let noticeAnswer = null;
let noticeQueue = Promise.resolve();

function noticeBox() {
    let modal = document.getElementById('noticeModal');
    if (modal) return modal;
    modal = Object.assign(document.createElement('div'), { className: 'modal', id: 'noticeModal' });
    modal.setAttribute('role', 'alertdialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-describedby', 'noticeText');
    modal.innerHTML = `
        <div class="modal-content notice-box" tabindex="-1">
            <p id="noticeText"></p>
            <div class="ws-actions">
                <button type="button" class="btn btn-primary" id="noticeOk"></button>
                <button type="button" class="btn btn-outline" id="noticeCancel">Cancel</button>
            </div>
        </div>`;
    document.body.append(modal);
    return modal;
}

// Resolves true (OK or the action) or false (Cancel).
function showNotice(message, { ok = 'OK', cancel = false } = {}) {
    return noticeQueue = noticeQueue.then(() => new Promise(resolve => {
        noticeBox();
        const okBtn = document.getElementById('noticeOk');
        document.getElementById('noticeText').textContent = String(message);
        document.getElementById('noticeCancel').hidden = !cancel;
        let left = 2;
        okBtn.disabled = true;
        okBtn.textContent = `${ok} (${left})`;
        const tick = setInterval(() => {
            if (--left > 0) { okBtn.textContent = `${ok} (${left})`; return; }
            clearInterval(tick);
            okBtn.disabled = false;
            okBtn.textContent = ok;
            okBtn.focus({ preventScroll: true });
        }, 1000);
        // answer null = Escape or a click outside: Cancel if there is one,
        // otherwise OK once it has unlocked.
        noticeAnswer = answer => {
            if (answer === null) {
                if (cancel) answer = false;
                else if (okBtn.disabled) return;
                else answer = true;
            }
            clearInterval(tick);
            noticeAnswer = null;
            closeModal('noticeModal');
            resolve(answer);
        };
        okBtn.onclick = () => noticeAnswer(true);
        document.getElementById('noticeCancel').onclick = () => noticeAnswer(false);
        openModal('noticeModal');
        // Keys go to the box, not the page behind it: Enter in a field
        // behind would run its action again (Login) and stack more messages.
        document.querySelector('#noticeModal .notice-box').focus({ preventScroll: true });
    }));
}

// NOTES: alert() slides a note in from the right without stopping the page.
// The grey bar along its bottom runs down (longer messages get longer; it
// pauses while the mouse is on the note), then the note slides back out;
// the × closes it sooner. A message already showing isn't added again.
// Notes are errors (red, with a red !) unless called alert(message, 'info'),
// so a new failure message is red without anyone remembering to mark it.
const noticePending = new Set();
window.alert = (message, kind = 'error') => {
    message = String(message);
    if (noticePending.has(message)) return;
    noticePending.add(message);
    let stack = document.getElementById('toastStack');
    if (!stack) {
        stack = Object.assign(document.createElement('div'), { id: 'toastStack' });
        stack.setAttribute('aria-live', 'polite');
        document.body.append(stack);
    }
    const toast = Object.assign(document.createElement('div'), { className: `toast toast-${kind}` });
    toast.setAttribute('role', 'status');
    toast.innerHTML = '<button type="button" class="toast-close" aria-label="Close">×</button><p></p><span class="toast-bar"></span>';
    toast.querySelector('p').textContent = message;
    const bar = toast.querySelector('.toast-bar');
    bar.style.animationDuration = `${Math.max(4, message.length / 15)}s`;
    const close = () => {
        if (toast.classList.contains('leaving')) return;
        noticePending.delete(message);
        toast.classList.add('leaving');
        toast.addEventListener('animationend', e => e.target === toast && toast.remove());
    };
    toast.querySelector('.toast-close').onclick = close;
    bar.addEventListener('animationend', close);
    stack.append(toast);
};
// A function (not const) so the Workflow Guide can answer it itself.
function confirmAction(message, ok = 'OK') {
    return showNotice(message, { ok, cancel: true });
}

// An in-page stand-in for prompt(). Some browsers block the built-in
// pop-up (the Claude app's browser, or Chrome after "don't let this page
// create more dialogs") and prompt() then quietly returns nothing.
// Resolves with the text, or null if they cancel or close it.
let askResolve = null;

function askText({ title, label, hint = '', value = '', placeholder = '', multiline = false, submit = 'Save' }) {
    askResolve?.(null);
    const field = document.getElementById(multiline ? 'askArea' : 'askInput');
    document.getElementById('askInput').hidden = multiline;
    document.getElementById('askArea').hidden = !multiline;
    document.getElementById('askTitle').textContent = title;
    document.getElementById('askLabel').textContent = label;
    document.getElementById('askLabel').htmlFor = field.id;
    document.getElementById('askHint').textContent = hint;
    document.getElementById('askSubmit').textContent = submit;
    Object.assign(field, { value, placeholder });
    openModal('askModal');
    field.focus();
    field.select();
    return new Promise(resolve => { askResolve = resolve; });
}

function answerAsk(submitted) {
    const multiline = document.getElementById('askInput').hidden;
    const text = document.getElementById(multiline ? 'askArea' : 'askInput').value;
    const resolve = askResolve;
    askResolve = null;
    closeModal('askModal');
    resolve?.(submitted ? text : null);
}

// ============================================================
// APPEARANCE (staff) — light/dark (Auto follows the device), set as
// data-mode on <html> for styles.css. A student's look is saved with their name
// (techs.look, 023), so it follows them; the admin's stays in this
// browser. The public page only follows the device's light/dark.
// ============================================================
const LOOK_DEFAULT = { mode: 'auto' };
const ADMIN_LOOK_KEY = 'btAdminLook';

function adminLook() {
    try { return JSON.parse(localStorage.getItem(ADMIN_LOOK_KEY)) || {}; } catch { return {}; }
}

function currentLook() {
    const saved = currentRole === 'admin' ? adminLook() : techs.find(t => t.id === currentTechId)?.look;
    return { ...LOOK_DEFAULT, ...saved };
}

function applyLook(look) {
    const root = document.documentElement.dataset;
    // The defaults leave the attribute off, so the plain CSS applies.
    for (const [key, fallback] of Object.entries(LOOK_DEFAULT)) {
        const value = look?.[key] ?? fallback;
        if (value === fallback) delete root[key]; else root[key] = value;
    }
}

function openAppearance() {
    const look = currentLook();
    for (const [key, value] of Object.entries(look)) {
        const radio = document.querySelector(`#lookForm input[name="${key}"][value="${value}"]`);
        if (radio) radio.checked = true;
    }
    document.getElementById('appearanceSaved').textContent = currentRole === 'admin'
        ? 'Saved on this computer.'
        : currentTechId ? `Saved with your name, ${currentTechName}, so it follows you to any class computer.` : 'Pick your name first to save it.';
    openModal('appearanceModal');
}

// Every change shows right away and is saved.
async function onLookChange() {
    const look = Object.fromEntries(new FormData(document.getElementById('lookForm')));
    applyLook(look);
    if (currentRole === 'admin') {
        try { localStorage.setItem(ADMIN_LOOK_KEY, JSON.stringify(look)); } catch { /* private mode: not kept */ }
        return;
    }
    const tech = techs.find(t => t.id === currentTechId);
    if (!tech) return;
    tech.look = look;
    const { error } = await db.from('techs').update({ look }).eq('id', tech.id);
    if (error) console.error('Error saving appearance:', error);
}

// ============================================================
// UPDATE LOG — changelog.json in the repo, one plain-English line per
// change (no security details: the file is public). Entries marked
// "admin" only show to the admin. A dot on Updates means something new
// since this browser last opened it.
// ============================================================
const UPDATES_SEEN_KEY = 'btUpdatesSeen';
let updateLog = null;

async function loadUpdateLog() {
    if (updateLog) return updateLog;
    try {
        const res = await fetch('changelog.json', { cache: 'no-cache' });
        updateLog = res.ok ? await res.json() : [];
    } catch { updateLog = []; }
    return updateLog;
}

const visibleUpdates = log => log.filter(u => !u.admin || currentRole === 'admin');

let updatesNoted = false; // the note shows once per sign-in (logging out reloads the page)

async function markNewUpdates() {
    const newest = visibleUpdates(await loadUpdateLog())[0]?.date || '';
    let seen = '';
    try { seen = localStorage.getItem(UPDATES_SEEN_KEY) || ''; } catch { /* private mode */ }
    const unseen = !!newest && newest > seen;
    document.querySelectorAll('.update-dot').forEach(dot => dot.hidden = !unseen);
    if (unseen && !updatesNoted) alert('There are new, unchecked updates', 'info');
    updatesNoted = true;
}

// One day at a time, newest first: it opens on the latest day that had
// updates (days with none are skipped), and the arrows step through.
let updateDays = [];
let updateDay = 0;

function showUpdateDay(i) {
    window.getSelection()?.removeAllRanges(); // a double click selects the arrow; clear it
    if (i < 0 || i >= updateDays.length) return;
    updateDay = i;
    const [date, entries] = updateDays[i];
    document.getElementById('updateDayLabel').textContent =
        new Date(date + 'T00:00:00').toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    document.getElementById('updateOlder').disabled = i === updateDays.length - 1;
    document.getElementById('updateNewer').disabled = i === 0;
    document.getElementById('updateLogList').innerHTML = entries.map(u =>
        `<li><strong>${escapeHtml(u.title)}</strong><p>${escapeHtml(u.text)}</p></li>`).join('');
}

async function openUpdateLog() {
    const log = visibleUpdates(await loadUpdateLog());
    const byDay = new Map();
    log.forEach(u => byDay.set(u.date, [...(byDay.get(u.date) || []), u]));
    updateDays = [...byDay].sort(([a], [b]) => b.localeCompare(a));
    if (updateDays.length) showUpdateDay(0);
    else {
        document.getElementById('updateDayLabel').textContent = '';
        document.getElementById('updateLogList').innerHTML = '<li>No updates yet.</li>';
    }
    openModal('updateLogModal');
    try { if (log[0]) localStorage.setItem(UPDATES_SEEN_KEY, updateDays[0][0]); } catch { /* not kept */ }
    markNewUpdates();
}

// ============================================================
// STILL THERE? (techs and the admin) — like Netflix: after 15 minutes with no clicks,
// typing, taps, scrolling or mouse movement, ask if they're still there.
// No answer in 30 seconds signs them out, so a shared class computer
// isn't left signed in. Times use timestamps, so a hidden tab (whose
// timers run slowly) still signs out on time when it's checked.
// ============================================================
const IDLE_LIMIT_MS = 15 * 60 * 1000;
const ANSWER_MS = 30 * 1000;
let lastActive = Date.now();
let answerBy = null; // set while "Still there?" is showing

['pointerdown', 'pointermove', 'keydown', 'scroll', 'touchstart'].forEach(type =>
    document.addEventListener(type, () => { lastActive = Date.now(); }, { capture: true, passive: true }));

function checkStillThere() {
    if (!STAFF_PAGE || !currentRole) return;
    const modal = document.getElementById('stillThereModal');
    if (answerBy === null) {
        if (Date.now() - lastActive < IDLE_LIMIT_MS) return;
        answerBy = Date.now() + ANSWER_MS;
        openModal('stillThereModal');
    } else if (modal.style.display !== 'flex') {
        return stillHere(); // closed with Escape or a click outside: they're here
    }
    const left = Math.ceil((answerBy - Date.now()) / 1000);
    document.getElementById('stillThereCount').textContent = Math.max(0, left);
    if (left <= 0) { answerBy = null; logout(); }
}
setInterval(checkStillThere, 1000);

function stillHere() {
    answerBy = null;
    lastActive = Date.now();
    closeModal('stillThereModal');
}

// The role badge leads back to the staff tools from the public page.
function onRoleIndicatorClick() {
    if (!STAFF_PAGE) location.href = 'staff.html';
}

// Name menu (staff page): close it on a pick, a click outside, or Escape.
document.addEventListener('click', e => {
    const menu = document.getElementById('accountMenu');
    if (menu?.open && (!menu.contains(e.target) || e.target.closest('.account-panel button'))) menu.open = false;
});
document.addEventListener('keydown', e => {
    const menu = document.getElementById('accountMenu');
    if (e.key === 'Escape' && menu?.open) { menu.open = false; menu.querySelector('summary').focus(); }
});


// ============================================================
// START — waits for DOM so window.supabase is guaranteed loaded
// ============================================================
document.addEventListener('DOMContentLoaded', async () => {
    if (!STAFF_PAGE) renderPricing();

    db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        global: {
            fetch: (url, options = {}) => {
                const headers = new Headers(options.headers);
                if (staffToken) headers.set('x-staff-token', staffToken);
                return fetch(url, { ...options, headers });
            }
        }
    });

    // The role comes from the server, not sessionStorage, so an expired
    // or forged session just lands on the public view.
    staffToken = sessionStorage.getItem('bocesStaffToken');
    if (staffToken) {
        const { data: role } = await db.rpc('current_staff_role');
        if (role) {
            currentRole = role;
            if (role === 'tech') {
                currentSession = (await db.rpc('current_staff_group')).data;
                currentTechId = (await db.rpc('current_tech_id')).data;
            }
        } else {
            staffToken = null;
            sessionStorage.removeItem('bocesStaffToken');
        }
    }

    if (!STAFF_PAGE) {
        renderMyRepairs();
        // "Track repair" anywhere jumps to the box with the keyboard ready.
        document.querySelectorAll('a[href="#track"]').forEach(a => a.addEventListener('click', () =>
            setTimeout(() => document.getElementById('trackCodeInput').focus({ preventScroll: true }), 400)));
        // The QR code on the customer slip opens btrepairlabs.com/?code=… straight to their repair.
        const linkedCode = new URLSearchParams(location.search).get('code');
        if (linkedCode) {
            document.getElementById('trackCodeInput').value = linkedCode;
            document.getElementById('track').scrollIntoView();
            trackRepair();
        }
    }
    if (STAFF_PAGE && !currentRole) openModal('loginModal');
    await loadData();
});
