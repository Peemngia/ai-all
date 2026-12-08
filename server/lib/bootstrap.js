// Configure a fresh (or restored) instance from environment variables, so a host with a temporary disk can rebuild its setup on every start.
//   APP_SETTINGS     JSON object {"registration_mode":"invite", ...} with FULL keys, e.g. {"app.registration_mode":"invite","ai.ai_titles":false}
//   AI_KEY_<ID>      API key for a built-in provider, e.g. AI_KEY_GEMINI, AI_KEY_GROQ, AI_KEY_OPENROUTER, AI_KEY_ANTHROPIC (also enables it)
//   AI_PROVIDERS     JSON array of custom providers [{"id":"my","name":"My AI","type":"openai","url":"https://...","model":"x","api_key":"..."}]
//   PAYMENT_METHODS  JSON array of donation destinations (only used while the table is empty)
const Pay = require('./payments');
function applyEnv(app, env = process.env, log = console.log) {
  const { S, db, providers } = app, out = { settings: 0, keys: 0, providers: 0, payments: 0, errors: [] }, json = (k) => { if (!env[k]) return null; try { return JSON.parse(env[k]); } catch { out.errors.push(`${k} is not valid JSON`); return null; } };
  const st = json('APP_SETTINGS'); if (st && typeof st === 'object') for (const [k, v] of Object.entries(st)) { try { S.set(k, v); out.settings++; } catch (e) { out.errors.push(`APP_SETTINGS ${k}: ${e.message}`); } }
  for (const row of db.prepare('SELECT id FROM ai_providers').all()) { const v = env['AI_KEY_' + row.id.toUpperCase().replace(/[^A-Z0-9]/g, '_')]; if (v && v.trim()) { try { providers.save({ id: row.id, api_key: v.trim(), enabled: true }); out.keys++; } catch (e) { out.errors.push(`AI_KEY_${row.id}: ${e.message}`); } } }
  const pr = json('AI_PROVIDERS'); if (Array.isArray(pr)) for (const p of pr) { try { providers.save({ enabled: true, ...p }, { create: !db.prepare('SELECT 1 FROM ai_providers WHERE id=?').get(String(p.id || '').toLowerCase()) }); out.providers++; } catch (e) { out.errors.push(`AI_PROVIDERS ${p && p.id}: ${e.message}`); } }
  const pm = json('PAYMENT_METHODS'); if (Array.isArray(pm) && !db.prepare('SELECT 1 FROM payment_methods LIMIT 1').get()) for (const m of pm) { try { Pay.create(db, m); out.payments++; } catch (e) { out.errors.push(`PAYMENT_METHODS: ${e.message}`); } }
  if (out.settings || out.keys || out.providers || out.payments || out.errors.length) log(`env config applied: ${out.settings} settings, ${out.keys} AI keys, ${out.providers} custom providers, ${out.payments} payment destinations${out.errors.length ? '; PROBLEMS: ' + out.errors.join(' | ') : ''}`);
  return out;
}
module.exports = { applyEnv };
