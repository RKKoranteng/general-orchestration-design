// Shared by every engine module.

// Every apply calls this first, with the host name the database itself reports.
function assertShadow(host) {
  if (!/^shadow-/i.test(String(host || ''))) throw new Error(`'${host}' isn't a shadow server. Refusing to change it.`);
}

// Runs each change on its own, so one unsupported setting doesn't stop the rest.
async function applyEach(items, name, change) {
  const applied = [], skipped = [];
  for (const item of items) {
    try { await change(item); applied.push(name(item)); } catch (e) { skipped.push(`${name(item)}: ${e.message}`); }
  }
  return { applied, skipped };
}

const isExplainable = sql => /^\s*(\/\*[\s\S]*?\*\/\s*)*(select|with|insert|update|delete|merge|replace)\b/i.test(sql || '');

module.exports = { assertShadow, applyEach, isExplainable };
