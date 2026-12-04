// Outbound mock: every subrequest the main worker makes lands here.
// Replies come from __mock_rules; every call is recorded in __mock_log.

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = `${request.method} ${url.host}${url.pathname}`;
    const rule = await env.DB.prepare(
      'SELECT id, status, body, expect, hits FROM __mock_rules WHERE key = ? AND hits < expect ORDER BY id LIMIT 1',
    ).bind(key).first();
    if (!rule) {
      await env.DB.prepare('INSERT INTO __mock_log(key,ok) VALUES (?,0)').bind(key).run();
      return new Response(`unmocked outbound: ${key}`, { status: 599 });
    }
    await env.DB.batch([
      env.DB.prepare('UPDATE __mock_rules SET hits = hits + 1 WHERE id = ?').bind(rule.id),
      env.DB.prepare('INSERT INTO __mock_log(key,ok) VALUES (?,1)').bind(key),
    ]);
    return new Response(rule.body, {
      status: rule.status,
      headers: { 'Content-Type': 'application/json' },
    });
  },
};
