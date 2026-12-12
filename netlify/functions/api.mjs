import { createClient } from '@supabase/supabase-js';
import crypto from 'node:crypto';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const makeKey = () => 'sk-proxy-' + crypto.randomBytes(12).toString('hex');
const makeInvite = () => 'INV-' + crypto.randomBytes(4).toString('hex').toUpperCase();

export default async (req) => {
  if (req.method !== 'POST') {
    return Response.json({ error: 'Method Not Allowed' }, { status: 405 });
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  const { action, key } = body;

  // 1. REGISTER WITH INVITE CODE
  if (action === 'register') {
    const username = (body.username || '').trim();
    const code = (body.code || '').trim().toUpperCase();
    if (!username || !code) return Response.json({ error: 'Username and invite code required.' }, { status: 400 });

    const { data: invite } = await supabase
      .from('invite_codes')
      .select('*')
      .eq('code', code)
      .eq('is_used', false)
      .single();

    if (!invite) return Response.json({ error: 'Invalid or already used invite code.' }, { status: 400 });

    const newKey = makeKey();
    const { data: newUser, error: userErr } = await supabase
      .from('users')
      .insert({
        username,
        virtual_key: newKey,
        credit_limit: invite.credit_limit,
        is_admin: false,
      })
      .select()
      .single();

    if (userErr) return Response.json({ error: 'Username already taken.' }, { status: 400 });

    await supabase
      .from('invite_codes')
      .update({ is_used: true, used_by: newUser.id })
      .eq('code', code);

    return Response.json({ key: newKey });
  }

  // 2. AUTHENTICATE USER BY VIRTUAL KEY (Required for all other actions)
  if (!key) return Response.json({ error: 'API key required.' }, { status: 401 });

  const { data: user } = await supabase
    .from('users')
    .select('*')
    .eq('virtual_key', key.trim())
    .single();

  if (!user) return Response.json({ error: 'Invalid API key.' }, { status: 401 });
  if (!user.is_active) return Response.json({ error: 'Account is suspended.' }, { status: 403 });

  // 3. LOGIN / LOAD DASHBOARD DATA
  if (action === 'login') {
    const { data: logs } = await supabase
      .from('usage_logs')
      .select('model, prompt_tokens, completion_tokens, cost, created_at')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
      .limit(20);

    const { data: models } = await supabase
      .from('models')
      .select('public_id, input_price, output_price, is_enabled')
      .order('public_id');

    const payload = {
      user,
      logs: logs || [],
      models: user.is_admin ? (models || []) : (models || []).filter((m) => m.is_enabled),
    };

    if (user.is_admin) {
      const [{ data: allUsers }, { data: invites }] = await Promise.all([
        supabase.from('users').select('*').order('created_at', { ascending: true }),
        supabase.from('invite_codes').select('*').eq('is_used', false).order('created_at', { ascending: false }),
      ]);
      payload.allUsers = allUsers || [];
      payload.invites = invites || [];
    }

    return Response.json(payload);
  }

  // 4. ROTATE OWN VIRTUAL KEY
  if (action === 'rotate_key') {
    const newKey = makeKey();
    await supabase.from('users').update({ virtual_key: newKey }).eq('id', user.id);
    return Response.json({ key: newKey });
  }

  // 5. ADMIN-ONLY ACTIONS
  if (!user.is_admin) {
    return Response.json({ error: 'Admin access required.' }, { status: 403 });
  }

  if (action === 'admin_create_invite') {
    const code = makeInvite();
    const limit = Number(body.credit_limit) || 5.0;
    await supabase.from('invite_codes').insert({ code, credit_limit: limit });
    return Response.json({ code });
  }

  if (action === 'admin_topup') {
    const { data: target } = await supabase.from('users').select('credit_limit').eq('id', body.user_id).single();
    if (!target) return Response.json({ error: 'User not found.' }, { status: 404 });
    const newLimit = Number(target.credit_limit) + Number(body.amount || 5);
    await supabase.from('users').update({ credit_limit: newLimit }).eq('id', body.user_id);
    return Response.json({ ok: true });
  }

  if (action === 'admin_toggle_user') {
    if (body.user_id === user.id) return Response.json({ error: 'Cannot suspend yourself.' }, { status: 400 });
    await supabase.from('users').update({ is_active: Boolean(body.is_active) }).eq('id', body.user_id);
    return Response.json({ ok: true });
  }

  if (action === 'admin_toggle_model') {
    await supabase.from('models').update({ is_enabled: Boolean(body.is_enabled) }).eq('public_id', body.public_id);
    return Response.json({ ok: true });
  }

  if (action === 'admin_add_model') {
    const { public_id, upstream_id, input_price, output_price } = body;
    if (!public_id || !upstream_id) return Response.json({ error: 'Model IDs required.' }, { status: 400 });
    const { error } = await supabase.from('models').upsert({
      public_id: public_id.trim(),
      upstream_id: upstream_id.trim(),
      input_price: Number(input_price) || 0,
      output_price: Number(output_price) || 0,
      is_enabled: true,
    });
    if (error) return Response.json({ error: error.message }, { status: 400 });
    return Response.json({ ok: true });
  }

  return Response.json({ error: 'Unknown action' }, { status: 400 });
};

export const config = {
  path: '/api/app',
};
