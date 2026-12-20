function loadDB() {
  const defaultAdmin = {
    id: crypto.randomUUID(),
    telegram_user_id: 8296819623,
    chat_id: 8296819623,
    display_name: 'Primary Telegram Admin',
    telegram_username: null,
    is_active: true,
    last_ping_message_id: null,
    created_at: new Date().toISOString()
  };

  if (!fs.existsSync(DATA_FILE)) {
    const initial = {
      applications: [],
      application_status_history: [],
      telegram_admins: [defaultAdmin],
      telegram_message_refs: [],
      telegram_audit_log: [],
      sessions: {}
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2), 'utf8');
    return initial;
  }

  try {
    const data = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    if (!Array.isArray(data.telegram_admins)) data.telegram_admins = [];
    const exists = data.telegram_admins.find(
      (a) => String(a.telegram_user_id) === '8296819623'
    );
    if (!exists) {
      data.telegram_admins.push(defaultAdmin);
      fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2), 'utf8');
    } else {
      exists.chat_id = 8296819623;
      exists.is_active = true;
    }
    return data;
  } catch {
    return {
      applications: [],
      application_status_history: [],
      telegram_admins: [defaultAdmin],
      telegram_message_refs: [],
      telegram_audit_log: [],
      sessions: {}
    };
  }
}
