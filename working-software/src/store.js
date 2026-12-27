import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { CLASSIFICATIONS, OFF_CODE, parseInspections } from '../../shared/protocol.js';

const problem = (status, message) => Object.assign(new Error(message), { status });
const OFFLINE_MS = 5000, BLINK_MS = 6000, BLINK_WAIT_MS = 60000, PENDING_BOARD_MS = 600000, HOLD_LEASE_MS = 600000;

// Every table has its own queue, Start/Pause state, light duration, board and board key.
// A method called without a table uses the only one; with several tables it refuses to guess.
export class Store {
  constructor(filename, { deviceId = 'table-01', now = () => Date.now() } = {}) {
    this.now = now; this.live = new Map(); this.released = new Set(); this.newBoard = null; this.vision = { last_seen: null, heartbeat_at: null, source: 'AI server' };
    this.db = new DatabaseSync(filename);
    try { fs.chmodSync(filename, 0o600); } catch { /* Holds the board keys; Windows has no such permissions. */ }
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS inspections (id INTEGER PRIMARY KEY AUTOINCREMENT, cloth_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', dispatched_at INTEGER, acknowledged_at INTEGER, finished_at INTEGER, display_ms INTEGER, reason TEXT);
      CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, ids TEXT NOT NULL, fingerprint TEXT);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, message TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS tables (id TEXT PRIMARY KEY, name TEXT NOT NULL, token TEXT, chip TEXT, paused INTEGER NOT NULL DEFAULT 1, display_ms INTEGER NOT NULL DEFAULT 3000, created_at INTEGER NOT NULL, removed_at INTEGER);`);
    const lacks = (table, column) => !this.db.prepare(`PRAGMA table_info(${table})`).all().some(x => x.name === column);
    if (lacks('receipts', 'fingerprint')) this.db.exec('ALTER TABLE receipts ADD COLUMN fingerprint TEXT');
    if (lacks('events', 'table_id')) this.db.exec('ALTER TABLE events ADD COLUMN table_id TEXT');
    if (!this.db.prepare('SELECT 1 FROM tables LIMIT 1').get()) {
      const saved = Number(this.db.prepare("SELECT value FROM settings WHERE key='display_ms'").get()?.value);
      // No token: the first table uses the shared device key until a board is set up for it.
      this.db.prepare('INSERT INTO tables(id,name,display_ms,created_at) VALUES (?,?,?,?)').run(deviceId, 'Table 1', saved || 3000, this.now());
    }
    if (lacks('inspections', 'table_id')) {
      this.db.exec('ALTER TABLE inspections ADD COLUMN table_id TEXT');
      this.db.prepare('UPDATE inspections SET table_id=?').run(this.db.prepare('SELECT id FROM tables ORDER BY rowid LIMIT 1').get().id);
    }
    // hold = 1: the light stays on until the operator closes the result, instead of for display_ms.
    if (lacks('inspections', 'hold')) this.db.exec('ALTER TABLE inspections ADD COLUMN hold INTEGER NOT NULL DEFAULT 0');
    this.db.exec('DROP INDEX IF EXISTS queue_state; CREATE INDEX IF NOT EXISTS table_queue ON inspections(table_id,state,id);');
    this.db.exec('UPDATE tables SET paused=1');
    this.db.prepare("UPDATE inspections SET state='interrupted',reason='Controller restarted',finished_at=? WHERE state='active'").run(this.now());
    this.event('Controller started. Outputs paused until an operator starts the line.');
  }

  // ---- tables
  tables() { return this.db.prepare('SELECT * FROM tables WHERE removed_at IS NULL ORDER BY rowid').all(); }
  table(id) { return this.db.prepare('SELECT * FROM tables WHERE id=? AND removed_at IS NULL').get(id); }
  tableByChip(chip) { return chip ? this.db.prepare('SELECT * FROM tables WHERE chip=? AND removed_at IS NULL').get(chip) : undefined; }
  resolve(id) {
    if (id !== undefined && id !== null && id !== '') {
      const found = typeof id === 'string' && this.table(id);
      if (!found) throw problem(404, 'This table no longer exists. Choose another table.');
      return found;
    }
    const all = this.tables();
    if (all.length > 1) throw problem(409, 'There are several tables. Choose which one this is for.');
    return all[0];
  }
  state(id) {
    if (!this.live.has(id)) this.live.set(id, { device: null, offId: randomUUID(), blink: null });
    return this.live.get(id);
  }
  online(id) { const { device } = this.state(id); return !!device && this.now() - device.last_seen <= OFFLINE_MS; }
  get paused() { return !!this.resolve().paused; }
  summaries() {
    return this.tables().map(t => ({ id: t.id, name: t.name, paused: !!t.paused, online: this.online(t.id), busy: !!this.active(t.id), chip: t.chip, output: this.online(t.id) ? this.state(t.id).device.output : 'off',
      pending: this.db.prepare("SELECT COUNT(*) AS n FROM inspections WHERE table_id=? AND state='pending'").get(t.id).n }));
  }
  checkName(name, exceptId) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 40 || /[\x00-\x1f]/.test(name)) throw problem(400, 'Give the table a name of 1–40 characters.');
    const clean = name.trim();
    if (this.tables().some(t => t.id !== exceptId && t.name.toLowerCase() === clean.toLowerCase())) throw problem(409, `There is already a table called “${clean}”.`);
    return clean;
  }
  rename(id, name) {
    const table = this.resolve(id), clean = this.checkName(name, table.id);
    this.db.prepare('UPDATE tables SET name=? WHERE id=?').run(clean, table.id);
    this.event(`${table.name} renamed to ${clean}.`, table.id);
  }
  remove(id) {
    const table = this.resolve(id);
    if (!table.paused) throw problem(409, `Pause ${table.name} before removing it.`);
    if (this.tables().length === 1) throw problem(409, 'This is the only table. Add another one first, or rename this one.');
    this.db.prepare("UPDATE inspections SET state='cancelled',reason='Table removed',finished_at=? WHERE table_id=? AND state='pending'").run(this.now(), table.id);
    this.db.prepare('UPDATE tables SET removed_at=?,token=NULL,chip=NULL WHERE id=?').run(this.now(), table.id);
    this.live.delete(table.id); this.event(`${table.name} removed. Its board can no longer connect; its history is kept in the export.`);
  }

  // ---- boards. A new key only replaces the old one once the board has proved it works.
  beginBoard({ tableId, name, chip, confirmReplace }) {
    if (typeof chip !== 'string' || !/^[0-9a-f]{6,16}$/.test(chip)) throw problem(409, 'Check the board first.');
    let id, title;
    if (tableId) {
      const table = this.resolve(tableId); id = table.id; title = name === undefined ? table.name : this.checkName(name, id);
      if (!table.paused) throw problem(409, `Pause ${table.name} before setting up its ESP32.`);
      if (table.chip !== chip && (table.chip || this.online(id)) && confirmReplace !== true) throw problem(409, `${table.name} already has another ESP32. Confirm that this one replaces it.`);
    } else {
      title = this.checkName(name); id = `esp-${chip}`;
      for (let n = 2; this.db.prepare('SELECT 1 FROM tables WHERE id=?').get(id); n++) id = `esp-${chip}-${n}`;
    }
    const before = this.tableByChip(chip);
    if (before && !before.paused) throw problem(409, `This ESP32 is running ${before.name}. Pause that line first.`);
    this.newBoard = { id, name: title, isNew: !tableId, chip, token: randomBytes(24).toString('hex'), at: this.now() };
    return { device: id, token: this.newBoard.token, name: title };
  }
  boardWaiting(id) { return this.newBoard?.id === id && this.now() - this.newBoard.at < PENDING_BOARD_MS ? this.newBoard : null; }
  finishBoard(worked) {
    const board = this.newBoard; this.newBoard = null;
    if (!worked || !board) return;
    // The board now belongs to this table only. A table it came from is left without a valid key.
    this.db.prepare('UPDATE tables SET chip=NULL,token=? WHERE chip=? AND id<>?').run(randomBytes(24).toString('hex'), board.chip, board.id);
    if (board.isNew) this.db.prepare('INSERT INTO tables(id,name,token,chip,created_at) VALUES (?,?,?,?,?)').run(board.id, board.name, board.token, board.chip, this.now());
    else this.db.prepare('UPDATE tables SET token=?,chip=?,name=? WHERE id=?').run(board.token, board.chip, board.name, board.id);
    this.state(board.id).device = null; this.event(`ESP32 set up for ${board.name}.`, board.id);
  }

  event(message, tableId = null) {
    this.db.prepare('INSERT INTO events(at,message,table_id) VALUES (?,?,?)').run(this.now(), message, tableId);
    this.db.exec('DELETE FROM events WHERE id < (SELECT MAX(id)-500 FROM events)');
  }

  // ---- results
  ingest(input, source, receipt) {
    const items = parseInspections(input);
    const fingerprint=createHash('sha256').update(JSON.stringify(items)).digest('hex');
    if (receipt && (typeof receipt !== 'string' || receipt.length > 120 || !receipt.trim())) throw new Error('Idempotency-Key must be 1–120 characters.');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = receipt && this.db.prepare('SELECT ids,fingerprint FROM receipts WHERE key=?').get(receipt);
      if (previous) {
        if (previous.fingerprint && previous.fingerprint!==fingerprint) throw problem(409,'This idempotency key was already used for different results.');
        this.db.exec('COMMIT'); this.vision.last_seen=this.now(); return { ids: JSON.parse(previous.ids), duplicate: true };
      }
      // 409 for an unknown table too: senders keep such a result for review instead of retrying forever.
      const targets = items.map(item => { try { return this.resolve(item.table_id); } catch (e) { throw problem(409, `${item.cloth_id}: ${e.message}`); } });
      const received = new Map(); for (const { id } of targets) received.set(id, (received.get(id) || 0) + 1);
      for (const [id, n] of received) if (this.db.prepare("SELECT COUNT(*) AS n FROM inspections WHERE table_id=? AND state IN ('pending','active')").get(id).n + n > 1000) throw problem(429,'Queue capacity is 1,000 results. Process or clear the queue first.');
      const insert = this.db.prepare('INSERT INTO inspections(table_id,cloth_id,status,payload,source,created_at,hold) VALUES (?,?,?,?,?,?,?)');
      const ids = items.map((item, i) => Number(insert.run(targets[i].id,item.cloth_id,item.status,JSON.stringify(item),source,this.now(),item.hold_light === true && !this.released.has(`${targets[i].id} ${item.cloth_id}`) ? 1 : 0).lastInsertRowid));
      if (receipt) this.db.prepare('INSERT INTO receipts(key,ids,fingerprint) VALUES (?,?,?)').run(receipt,JSON.stringify(ids),fingerprint);
      for (const [id, n] of received) this.event(`Received ${n} result${n === 1 ? '' : 's'} from ${source}.`, id);
      this.db.exec('COMMIT'); this.vision.last_seen=this.now(); return { ids, duplicate: false };
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  active(id) { return this.db.prepare("SELECT * FROM inspections WHERE table_id=? AND state='active' ORDER BY id LIMIT 1").get(id); }
  visionHeartbeat(input) {
    if (!input || typeof input!=='object' || Array.isArray(input) || (input.source!==undefined && (typeof input.source!=='string' || !input.source.trim() || input.source.length>80))) throw new Error('Heartbeat source must be a nonempty string of up to 80 characters.');
    this.vision={last_seen:this.now(),heartbeat_at:this.now(),source:input.source?.trim() || 'AI server'};
    return {accepted:true};
  }

  // ---- line control
  stop(reason, id) {
    this.db.prepare("UPDATE inspections SET state='interrupted',reason=?,finished_at=? WHERE table_id=? AND state='active'").run(reason,this.now(),id);
    this.db.prepare('UPDATE tables SET paused=1 WHERE id=?').run(id);
    this.state(id).offId = randomUUID(); this.event(reason, id);
  }
  stopAll(reason) { for (const { id } of this.tables()) this.stop(reason, id); }
  finish({ id, cloth_id, status }, tableId, how) {
    this.db.prepare("UPDATE inspections SET state='completed',finished_at=? WHERE id=?").run(this.now(),id);
    this.state(tableId).offId = randomUUID(); this.event(`${cloth_id} ${how}: ${status}.`, tableId);
  }
  // The operator closed a result: its light goes off now. If it was not on yet, it will be shown for the normal time only.
  release(id, clothId) {
    const item = clothId ? this.db.prepare("SELECT * FROM inspections WHERE table_id=? AND cloth_id=? AND state IN ('active','pending') ORDER BY id DESC LIMIT 1").get(id, clothId) : this.active(id);
    if (item?.hold && item.acknowledged_at) return this.finish(item, id, 'closed by operator');
    if (item) this.db.prepare('UPDATE inspections SET hold=0 WHERE id=?').run(item.id);
    else if (clothId) {  // closed before the result arrived here
      this.released.add(`${id} ${clothId}`); if (this.released.size > 200) this.released.delete(this.released.values().next().value);
    }
  }
  control(action, displayMs, tableId, clothId) {
    const { id, paused, name } = this.resolve(tableId), state = this.state(id);
    if (action === 'pause') this.stop('Operator paused the line. Active result interrupted.', id);
    else if (action === 'resume') {
      state.blink = null; this.db.prepare('UPDATE tables SET paused=0 WHERE id=?').run(id); state.offId = randomUUID(); this.event('Operator started the line.', id);
    } else if (action === 'clear') {
      if (!paused) throw problem(409,'Pause the line before clearing pending results.');
      this.db.prepare("UPDATE inspections SET state='cancelled',reason='Queue cleared by operator',finished_at=? WHERE table_id=? AND state='pending'").run(this.now(),id); this.event('Pending queue cleared.', id);
    } else if (action === 'settings') {
      if (!Number.isInteger(displayMs) || displayMs < 1000 || displayMs > 30000) throw new Error('Display duration must be 1,000–30,000 milliseconds.');
      this.db.prepare('UPDATE tables SET display_ms=? WHERE id=?').run(displayMs,id); this.event(`Display duration set to ${displayMs / 1000} seconds.`, id);
    } else if (action === 'release') {
      if (clothId !== undefined && (typeof clothId !== 'string' || !clothId || clothId.length > 80)) throw new Error('cloth_id must be a nonempty string of up to 80 characters.');
      this.release(id, clothId);
    } else if (action === 'blink') {
      if (this.active(id)) throw problem(409,`A result is lighting ${name} now. Close it first.`);
      // The 6 seconds start when the board fetches the command, so a short dropout does not swallow it.
      state.blink = { id: `blink-${randomUUID()}`, asked: this.now(), started: null };
    } else throw new Error('Unknown control action.');
    return this.overview(id);
  }
  tick() { for (const table of this.tables()) this.tickTable(table); }
  // A lost connection never pauses the line. A result the board has not confirmed stays the current one,
  // so its light comes on when the board is back; the display time starts with that confirmation.
  tickTable({ id }) {
    const now = this.now(), active = this.active(id);
    if (active?.acknowledged_at && !active.hold && now - active.acknowledged_at >= active.display_ms) this.finish(active, id, 'completed');
  }

  // ---- what each board asks and reports
  // `direct` boards (firmware 2.1) keep a light without being told again: a held one until the operator closes the
  // result, or ten minutes after the last contact; any other for its display time. Older boards need it renewed.
  command(tableId, direct = false) {
    const { id } = this.resolve(tableId); this.tickTable(this.table(id));
    const { paused, display_ms } = this.table(id), state = this.state(id), now = this.now(); let active = this.active(id);
    if (!paused && !active) {
      const next = this.db.prepare("SELECT * FROM inspections WHERE table_id=? AND state='pending' ORDER BY id LIMIT 1").get(id);
      if (next) {
        this.db.prepare("UPDATE inspections SET state='active',dispatched_at=?,display_ms=? WHERE id=?").run(now,display_ms,next.id);
        active = this.active(id); this.event(`${active.cloth_id} sent to ESP32.`, id);
      }
    }
    // A real result always goes before a blink.
    if (!active && state.blink?.started === null) state.blink = now - state.blink.asked < BLINK_WAIT_MS ? { ...state.blink, started: now } : null;
    const since = state.blink?.started ? now - state.blink.started : BLINK_MS;
    if (!active && since < BLINK_MS) {  // yellow on and off, to show which tower belongs to this table
      const on = Math.floor(since / 1000) % 2 === 0, status = on ? 'repairable' : 'off';
      return { command_id: state.blink.id, cloth_id: null, status, status_code: on ? CLASSIFICATIONS.repairable.code : OFF_CODE, lease_ms: 1500, reason: 'blink' };
    }
    if (!active || paused) return { command_id: state.offId, status: 'off', status_code: OFF_CODE, cloth_id: null, lease_ms: 4500, reason: paused ? 'paused' : 'idle' };
    return { command_id: String(active.id), cloth_id: active.cloth_id, status: active.status, status_code: CLASSIFICATIONS[active.status].code,
      lease_ms: !direct ? 4500 : active.hold ? HOLD_LEASE_MS : Math.max(0, active.display_ms - (active.acknowledged_at ? now - active.acknowledged_at : 0)) + 1000 };
  }
  report(report) {
    const table = typeof report.device_id === 'string' && this.table(report.device_id);
    if (!table) throw problem(403,'Device ID does not match a table.');
    if (!['off','good','defected','repairable'].includes(report.output) || typeof report.command_id !== 'string' || report.command_id.length > 80) throw new Error('Invalid device report.');
    const { id } = table; this.tickTable(table); const active = this.active(id), state = this.state(id), { paused } = this.table(id);
    const blinking = state.blink?.started && state.blink.id === report.command_id && report.output === 'repairable' && this.now() - state.blink.started < BLINK_MS + 2000;
    if (report.output !== 'off' && !blinking && (!active || paused || report.command_id !== String(active.id) || report.output !== active.status)) throw problem(409,'Stale or mismatched output. Turn all lights off and poll again.');
    const silent = state.device ? this.now() - state.device.last_seen : 0;
    if (silent > OFFLINE_MS) this.event(`ESP32 is back after ${Math.round(silent / 1000)} seconds without contact.`, id);
    state.device = { device_id: id, output: report.output, command_id: report.command_id, last_seen: this.now(), rssi: Number.isFinite(report.rssi) ? report.rssi : null, uptime_ms: Number.isFinite(report.uptime_ms) ? report.uptime_ms : null, firmware: typeof report.firmware === 'string' ? report.firmware.slice(0,40) : 'unknown' };
    // An "off" for the current result means the board released its light; the next poll shows it again.
    if (active && report.command_id === String(active.id) && report.output === active.status && !active.acknowledged_at) {
      this.db.prepare('UPDATE inspections SET acknowledged_at=? WHERE id=?').run(this.now(),active.id);
      this.event(`ESP32 reported ${active.status} output for ${active.cloth_id}.`, id);
    }
    return { accepted: true };
  }

  // ---- dashboard
  overview(tableId) {
    this.tick();
    if (!tableId && this.tables().length > 1) return { choose_table: true, tables: this.summaries(), server_time: this.now() };
    const table = this.resolve(tableId), { id } = table, { device } = this.state(id);
    const rows = this.db.prepare('SELECT * FROM inspections WHERE table_id=? ORDER BY id DESC LIMIT 100').all(id).map(row => ({...row,payload:JSON.parse(row.payload)}));
    const counts = Object.fromEntries(this.db.prepare('SELECT status,COUNT(*) AS n FROM inspections WHERE table_id=? GROUP BY status').all(id).map(x=>[x.status,x.n]));
    const states = Object.fromEntries(this.db.prepare('SELECT state,COUNT(*) AS n FROM inspections WHERE table_id=? GROUP BY state').all(id).map(x=>[x.state,x.n]));
    const active = this.active(id);
    const oldest=this.db.prepare("SELECT created_at FROM inspections WHERE table_id=? AND state='pending' ORDER BY id LIMIT 1").get(id);
    const vision={...this.vision,heartbeat_online:this.vision.heartbeat_at!==null ? this.now()-this.vision.heartbeat_at<=15000 : null,last_result_at:rows[0]?.created_at || null,last_cloth_id:rows[0]?.cloth_id || null,oldest_pending_ms:oldest ? this.now()-oldest.created_at : 0};
    return { table: { id, name: table.name }, tables: this.summaries(), paused:!!table.paused, display_ms:table.display_ms, counts, states, total:Object.values(counts).reduce((a,b)=>a+b,0), active:active ? {...active,payload:JSON.parse(active.payload)} : null, device: device ? {...device,online:this.online(id)} : {device_id:id,online:false,output:'off'}, vision, history:rows, queue:this.db.prepare("SELECT id,cloth_id,status,state FROM inspections WHERE table_id=? AND state='pending' ORDER BY id LIMIT 100").all(id), events:this.db.prepare('SELECT * FROM events WHERE table_id=? OR table_id IS NULL ORDER BY id DESC LIMIT 30').all(id), server_time:this.now() };
  }
  exportAll() { return this.db.prepare('SELECT i.*,t.name AS table_name FROM inspections i LEFT JOIN tables t ON t.id=i.table_id ORDER BY i.id').all().map(x=>({...x,payload:JSON.parse(x.payload)})); }
  close() { this.db.close(); }
}
