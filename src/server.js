import 'dotenv/config';
import express from 'express';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import AfricasTalking from 'africastalking';
import pg from 'pg';

const { Pool } = pg;
const __dirname = dirname(fileURLToPath(import.meta.url));

const app = express();
app.use(express.json());
app.use(express.static(join(__dirname, '../public')));

// ── NeonDB ────────────────────────────────────────────────────────────────────
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 10,
});

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS settings (
      key        TEXT PRIMARY KEY,
      value      TEXT        NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    );
    INSERT INTO settings (key, value) VALUES ('total_fees','20000')
      ON CONFLICT (key) DO NOTHING;

    CREATE TABLE IF NOT EXISTS payments (
      id           TEXT        PRIMARY KEY,
      admission_no TEXT        NOT NULL,
      student_name TEXT        NOT NULL,
      parent_name  TEXT        DEFAULT '',
      parent_phone TEXT        NOT NULL,
      amount_paid  NUMERIC(12,2) NOT NULL,
      prev_paid    NUMERIC(12,2) DEFAULT 0,
      total_paid   NUMERIC(12,2) NOT NULL,
      balance      NUMERIC(12,2) NOT NULL,
      overpaid     NUMERIC(12,2) DEFAULT 0,
      message      TEXT,
      sms_status   TEXT,
      message_id   TEXT,
      sms_cost     TEXT,
      source       TEXT        DEFAULT 'bank',
      slip_ref     TEXT        DEFAULT '',
      notes        TEXT        DEFAULT '',
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS broadcasts (
      id            TEXT        PRIMARY KEY,
      message       TEXT        NOT NULL,
      target        TEXT        DEFAULT 'all',
      success_count INT         DEFAULT 0,
      fail_count    INT         DEFAULT 0,
      created_at    TIMESTAMPTZ DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS student_results (
      id           TEXT        PRIMARY KEY,
      admission_no TEXT        NOT NULL,
      student_name TEXT        NOT NULL,
      parent_name  TEXT        DEFAULT '',
      parent_phone TEXT        NOT NULL,
      term         TEXT        DEFAULT '',
      year         TEXT        DEFAULT '',
      subjects     JSONB,
      total_score  NUMERIC(10,2),
      max_score    NUMERIC(10,2),
      grade        TEXT,
      percentage   NUMERIC(5,2),
      sms_status   TEXT,
      message_id   TEXT,
      sms_cost     TEXT,
      created_at   TIMESTAMPTZ DEFAULT NOW()
    );
  `);
  console.log('[DB] All tables ready');
}

async function getSetting(key) {
  const r = await pool.query('SELECT value FROM settings WHERE key=$1', [key]);
  return r.rows[0]?.value ?? null;
}

async function getTotalPaidFor(admissionNo) {
  const r = await pool.query(
    `SELECT COALESCE(SUM(amount_paid),0) AS total FROM payments WHERE UPPER(admission_no)=UPPER($1)`,
    [admissionNo]
  );
  return parseFloat(r.rows[0].total);
}

// ── Africa's Talking ──────────────────────────────────────────────────────────
const at  = AfricasTalking({ username: process.env.AT_USERNAME, apiKey: process.env.AT_API_KEY });
const sms = at.SMS;

async function sendSMS(phone, message) {
  const result = await sms.send({ to: [phone], message, from: process.env.AT_SENDER_ID });
  const r = result.SMSMessageData?.Recipients?.[0];
  return { status: r?.status ?? 'Success', messageId: r?.messageId ?? null, cost: r?.cost ?? null };
}

function calcGrade(pct) {
  if (pct >= 75) return 'A';
  if (pct >= 60) return 'B+';
  if (pct >= 50) return 'B';
  if (pct >= 40) return 'C';
  if (pct >= 30) return 'D';
  return 'E';
}

// ── Health ────────────────────────────────────────────────────────────────────
app.get('/api/health', (_req, res) =>
  res.json({ status:'ok', mode: process.env.AT_USERNAME, sender: process.env.AT_SENDER_ID, time: new Date().toISOString() })
);

// ── Settings ──────────────────────────────────────────────────────────────────
app.get('/api/settings/fees', async (_req, res) => {
  const v = await getSetting('total_fees');
  res.json({ success: true, totalFees: parseFloat(v) });
});

app.put('/api/settings/fees', async (req, res) => {
  const amount = parseFloat(req.body.totalFees);
  if (isNaN(amount) || amount <= 0) return res.status(400).json({ success:false, error:'Invalid amount' });
  await pool.query(
    `INSERT INTO settings(key,value,updated_at) VALUES('total_fees',$1,NOW())
     ON CONFLICT(key) DO UPDATE SET value=$1, updated_at=NOW()`,
    [amount.toString()]
  );
  res.json({ success: true, totalFees: amount });
});

// ── Bank payment  ─────────────────────────────────────────────────────────────
// Response: receipt only — no school financial details exposed to bank terminal
app.post('/api/bank/payment', async (req, res) => {
  const { admissionNo, studentName, parentName, parentPhone, amountPaid } = req.body;
  if (!admissionNo || !studentName || !parentPhone || !amountPaid)
    return res.status(400).json({ success:false, error:'All fields required' });

  const amount    = parseFloat(amountPaid);
  const totalFees = parseFloat(await getSetting('total_fees'));
  const prevPaid  = await getTotalPaidFor(admissionNo);
  const newTotal  = prevPaid + amount;
  const balance   = Math.max(0, totalFees - newTotal);
  const overpaid  = newTotal > totalFees ? newTotal - totalFees : 0;

  const greeting = parentName ? `Dear ${parentName}` : 'Dear Parent';
  // SMS now includes balance remaining
  const message = balance === 0
    ? `${greeting}, your payment of KES ${amount.toLocaleString()} for ${studentName} (Adm: ${admissionNo.toUpperCase()}) has been received. Fees are now fully paid. Thank you. — School Finance Office`
    : `${greeting}, your payment of KES ${amount.toLocaleString()} for ${studentName} (Adm: ${admissionNo.toUpperCase()}) has been received. Balance remaining: KES ${balance.toLocaleString()}. Thank you. — School Finance Office`;

  let smsStatus='Pending', messageId=null, smsCost=null;
  try {
    const r = await sendSMS(parentPhone, message);
    smsStatus=r.status; messageId=r.messageId; smsCost=r.cost;
  } catch(err) { console.error('[SMS]',err.message); smsStatus='SMS Failed'; }

  const id = `PAY-${Date.now()}`;
  await pool.query(
    `INSERT INTO payments(id,admission_no,student_name,parent_name,parent_phone,
      amount_paid,prev_paid,total_paid,balance,overpaid,message,sms_status,message_id,sms_cost,source)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'bank')`,
    [id, admissionNo.toUpperCase(), studentName, parentName||'', parentPhone,
     amount, prevPaid, newTotal, balance, overpaid, message, smsStatus, messageId, smsCost]
  );
  console.log(`[BANK] ${studentName} KES ${amount} | Balance KES ${balance} | SMS: ${smsStatus}`);
  // Return ONLY bank-facing receipt — no totalFees, no balance
  res.json({ success:true, receipt:{ id, admissionNo:admissionNo.toUpperCase(), studentName, parentName:parentName||'', parentPhone, amountPaid:amount, smsStatus, messageId, smsCost, timestamp:new Date().toISOString() } });
});

// ── Bursar manual entry ───────────────────────────────────────────────────────
app.post('/api/bursar/payment', async (req, res) => {
  const { admissionNo, studentName, parentName, parentPhone, amountPaid, slipRef, notes } = req.body;
  if (!admissionNo || !studentName || !parentPhone || !amountPaid)
    return res.status(400).json({ success:false, error:'Required fields missing' });

  const amount    = parseFloat(amountPaid);
  const totalFees = parseFloat(await getSetting('total_fees'));
  const prevPaid  = await getTotalPaidFor(admissionNo);
  const newTotal  = prevPaid + amount;
  const balance   = Math.max(0, totalFees - newTotal);
  const overpaid  = newTotal > totalFees ? newTotal - totalFees : 0;

  const greeting = parentName ? `Dear ${parentName}` : 'Dear Parent';
  const message = balance === 0
    ? `${greeting}, your payment of KES ${amount.toLocaleString()} for ${studentName} (Adm: ${admissionNo.toUpperCase()}) has been confirmed. Fees fully paid. Thank you. — School Finance Office`
    : `${greeting}, your payment of KES ${amount.toLocaleString()} for ${studentName} (Adm: ${admissionNo.toUpperCase()}) has been confirmed. Balance remaining: KES ${balance.toLocaleString()}. Thank you. — School Finance Office`;

  let smsStatus='Pending', messageId=null, smsCost=null;
  try {
    const r = await sendSMS(parentPhone, message);
    smsStatus=r.status; messageId=r.messageId; smsCost=r.cost;
  } catch(err) { smsStatus='SMS Failed'; }

  const id = `BUR-${Date.now()}`;
  await pool.query(
    `INSERT INTO payments(id,admission_no,student_name,parent_name,parent_phone,
      amount_paid,prev_paid,total_paid,balance,overpaid,message,sms_status,message_id,sms_cost,source,slip_ref,notes)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'bursar',$15,$16)`,
    [id, admissionNo.toUpperCase(), studentName, parentName||'', parentPhone,
     amount, prevPaid, newTotal, balance, overpaid, message, smsStatus, messageId, smsCost, slipRef||'', notes||'']
  );
  console.log(`[BURSAR] ${studentName} KES ${amount} | Balance KES ${balance} | SMS: ${smsStatus}`);
  res.json({ success:true, payment:{ id, admissionNo:admissionNo.toUpperCase(), studentName, parentPhone, amountPaid:amount, prevPaid, totalPaid:newTotal, balance, smsStatus, smsCost, timestamp:new Date().toISOString() }, totalFees });
});

// ── Payments list & stats (bursar) ────────────────────────────────────────────
app.get('/api/payments', async (_req, res) => {
  const totalFees = parseFloat(await getSetting('total_fees'));
  const r = await pool.query('SELECT * FROM payments ORDER BY created_at DESC');
  const payments = r.rows.map(p => ({ ...p, amount_paid:parseFloat(p.amount_paid), prev_paid:parseFloat(p.prev_paid), total_paid:parseFloat(p.total_paid), balance:parseFloat(p.balance), overpaid:parseFloat(p.overpaid) }));
  res.json({ success:true, payments, totalFees });
});

app.get('/api/student/:admissionNo', async (req, res) => {
  const adm = req.params.admissionNo.toUpperCase();
  const totalFees = parseFloat(await getSetting('total_fees'));
  const r = await pool.query('SELECT * FROM payments WHERE UPPER(admission_no)=$1 ORDER BY created_at DESC', [adm]);
  const payments = r.rows.map(p => ({ ...p, amount_paid:parseFloat(p.amount_paid) }));
  const paid = payments.reduce((s,p)=>s+p.amount_paid, 0);
  res.json({ success:true, admissionNo:adm, totalPaid:paid, balance:Math.max(0,totalFees-paid), payments, totalFees });
});

app.get('/api/stats', async (_req, res) => {
  const totalFees = parseFloat(await getSetting('total_fees'));
  const r = await pool.query(`SELECT COUNT(*) AS pc, COALESCE(SUM(amount_paid),0) AS tc, COUNT(DISTINCT admission_no) AS sc FROM payments`);
  const s = r.rows[0];
  const sc = parseInt(s.sc);
  res.json({ success:true, totalFees, totalCollected:parseFloat(s.tc), totalOutstanding:Math.max(0,totalFees*sc-parseFloat(s.tc)), paymentsCount:parseInt(s.pc), studentCount:sc });
});

// ── Manual SMS (bursar) ───────────────────────────────────────────────────────
app.post('/api/send-sms', async (req, res) => {
  const { phone, message } = req.body;
  if (!phone || !message) return res.status(400).json({ success:false, error:'phone and message required' });
  try {
    const r = await sendSMS(phone, message);
    res.json({ success:true, ...r });
  } catch(err) { res.status(500).json({ success:false, error:err.message }); }
});

// ── Admin: analytics ──────────────────────────────────────────────────────────
app.get('/api/admin/analytics', async (_req, res) => {
  const totalFees = parseFloat(await getSetting('total_fees'));

  // Last 7 days daily totals
  const dailyR = await pool.query(`
    SELECT TO_CHAR(created_at,'Mon DD') AS label,
           COALESCE(SUM(amount_paid),0) AS total,
           COUNT(*) AS count
    FROM payments
    WHERE created_at >= NOW() - INTERVAL '7 days'
    GROUP BY DATE(created_at), TO_CHAR(created_at,'Mon DD')
    ORDER BY DATE(created_at)
  `);

  // Source breakdown
  const sourceR = await pool.query(`
    SELECT source, COUNT(*) AS count, COALESCE(SUM(amount_paid),0) AS total
    FROM payments GROUP BY source
  `);

  // Per-student summary
  const studentR = await pool.query(`
    SELECT admission_no, MAX(student_name) AS student_name,
           SUM(amount_paid) AS total_paid
    FROM payments
    GROUP BY admission_no
    ORDER BY total_paid DESC
    LIMIT 10
  `);

  // Monthly totals (last 6 months)
  const monthlyR = await pool.query(`
    SELECT TO_CHAR(created_at,'Mon YYYY') AS label,
           COALESCE(SUM(amount_paid),0) AS total,
           COUNT(*) AS count
    FROM payments
    WHERE created_at >= NOW() - INTERVAL '6 months'
    GROUP BY TO_CHAR(created_at,'Mon YYYY'), DATE_TRUNC('month',created_at)
    ORDER BY DATE_TRUNC('month',created_at)
  `);

  res.json({
    success: true,
    totalFees,
    daily:   dailyR.rows.map(r=>({...r, total:parseFloat(r.total), count:parseInt(r.count)})),
    monthly: monthlyR.rows.map(r=>({...r, total:parseFloat(r.total), count:parseInt(r.count)})),
    sources: sourceR.rows.map(r=>({...r, count:parseInt(r.count), total:parseFloat(r.total)})),
    students: studentR.rows.map(r=>({
      admission_no: r.admission_no,
      student_name: r.student_name,
      total_paid:   parseFloat(r.total_paid),
      balance:      Math.max(0, totalFees - parseFloat(r.total_paid)),
      percentage:   Math.min(100, Math.round((parseFloat(r.total_paid)/totalFees)*100)),
    })),
  });
});

// ── Admin: all parent phones ──────────────────────────────────────────────────
app.get('/api/admin/parents', async (_req, res) => {
  const r = await pool.query(`
    SELECT DISTINCT parent_phone, MAX(parent_name) AS parent_name, MAX(student_name) AS student_name
    FROM payments GROUP BY parent_phone ORDER BY MAX(student_name)
  `);
  res.json({ success:true, parents: r.rows, count: r.rows.length });
});

// ── Admin: broadcast SMS ──────────────────────────────────────────────────────
app.post('/api/admin/broadcast', async (req, res) => {
  const { message, target, phone } = req.body; // target: 'all' | 'single'
  if (!message) return res.status(400).json({ success:false, error:'message required' });

  let phones = [];
  if (target === 'all') {
    const r = await pool.query('SELECT DISTINCT parent_phone FROM payments');
    phones = r.rows.map(x=>x.parent_phone);
    if (!phones.length) return res.status(400).json({ success:false, error:'No parents found in system' });
  } else {
    if (!phone) return res.status(400).json({ success:false, error:'phone required for single target' });
    phones = [phone];
  }

  const results = [];
  for (const p of phones) {
    try {
      const r = await sendSMS(p, message);
      results.push({ phone:p, status:r.status, cost:r.cost });
    } catch(err) {
      results.push({ phone:p, status:'Failed', error:err.message });
    }
  }

  const ok   = results.filter(r=>r.status==='Success'||r.status==='Sent').length;
  const fail = results.length - ok;
  const id   = `BCT-${Date.now()}`;
  await pool.query(
    'INSERT INTO broadcasts(id,message,target,success_count,fail_count) VALUES($1,$2,$3,$4,$5)',
    [id, message, target==='all'?'all':phone, ok, fail]
  );
  console.log(`[BROADCAST] sent=${ok} failed=${fail} target=${target}`);
  res.json({ success:true, id, results, successCount:ok, failCount:fail, total:phones.length });
});

// ── Admin: broadcasts history ─────────────────────────────────────────────────
app.get('/api/admin/broadcasts', async (_req, res) => {
  const r = await pool.query('SELECT * FROM broadcasts ORDER BY created_at DESC LIMIT 50');
  res.json({ success:true, broadcasts: r.rows });
});

// ── Admin: send student results ───────────────────────────────────────────────
app.post('/api/admin/results', async (req, res) => {
  const { admissionNo, studentName, parentName, parentPhone, term, year, subjects } = req.body;
  if (!admissionNo||!studentName||!parentPhone||!subjects?.length)
    return res.status(400).json({ success:false, error:'Required fields missing' });

  const totalScore = subjects.reduce((s,sub)=>s+parseFloat(sub.score||0), 0);
  const maxScore   = subjects.reduce((s,sub)=>s+parseFloat(sub.maxScore||100), 0);
  const pct        = maxScore > 0 ? (totalScore/maxScore)*100 : 0;
  const grade      = calcGrade(pct);

  const greeting   = parentName ? `Dear ${parentName}` : 'Dear Parent';
  const subjLine   = subjects.map(s=>`${s.name}:${s.score}/${s.maxScore}`).join(', ');
  const message    = `${greeting}, ${studentName} (Adm:${admissionNo.toUpperCase()}) ${term||'Term'} ${year||new Date().getFullYear()} Results - ${subjLine}. Total:${totalScore}/${maxScore} (${pct.toFixed(0)}%) Grade:${grade}. — School`;

  let smsStatus='Pending', messageId=null, smsCost=null;
  try {
    const r = await sendSMS(parentPhone, message);
    smsStatus=r.status; messageId=r.messageId; smsCost=r.cost;
  } catch(err) { smsStatus='SMS Failed'; }

  const id = `RES-${Date.now()}`;
  await pool.query(
    `INSERT INTO student_results(id,admission_no,student_name,parent_name,parent_phone,term,year,subjects,total_score,max_score,grade,percentage,sms_status,message_id,sms_cost)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [id, admissionNo.toUpperCase(), studentName, parentName||'', parentPhone,
     term||'', year||String(new Date().getFullYear()), JSON.stringify(subjects),
     totalScore, maxScore, grade, pct.toFixed(2), smsStatus, messageId, smsCost]
  );
  console.log(`[RESULTS] ${studentName} Grade:${grade} ${pct.toFixed(0)}% | SMS: ${smsStatus}`);
  res.json({ success:true, result:{ id, studentName, admissionNo:admissionNo.toUpperCase(), grade, percentage:pct.toFixed(1), totalScore, maxScore, smsStatus, smsCost, message } });
});

// ── Admin: results history ────────────────────────────────────────────────────
app.get('/api/admin/results-history', async (_req, res) => {
  const r = await pool.query('SELECT * FROM student_results ORDER BY created_at DESC LIMIT 50');
  res.json({ success:true, results: r.rows.map(r=>({...r, total_score:parseFloat(r.total_score), max_score:parseFloat(r.max_score), percentage:parseFloat(r.percentage)})) });
});

// ── Start ─────────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
initDB().then(()=>{
  app.listen(PORT, ()=>{
    console.log(`\n  ╔══════════════════════════════════════╗`);
    console.log(`  ║   Demo Secondary School — Fee System ║`);
    console.log(`  ╠══════════════════════════════════════╣`);
    console.log(`  ║  Home   : http://localhost:${PORT}       ║`);
    console.log(`  ║  Bank   : http://localhost:${PORT}/bank  ║`);
    console.log(`  ║  School : http://localhost:${PORT}/school║`);
    console.log(`  ║  Admin  : http://localhost:${PORT}/admin ║`);
    console.log(`  ║  Mode   : AT SANDBOX | NeonDB          ║`);
    console.log(`  ╚══════════════════════════════════════╝\n`);
  });
}).catch(err=>{ console.error('[FATAL]',err.message); process.exit(1); });
