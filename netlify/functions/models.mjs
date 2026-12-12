import { createClient } from '@supabase/supabase-js';

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

export default async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const authHeader = req.headers.get('authorization') || '';
  const virtualKey = authHeader.replace(/^Bearer\s+/i, '').trim();

  const { data: user } = await supabase
    .from('users')
    .select('id, is_active')
    .eq('virtual_key', virtualKey)
    .single();

  if (!user || !user.is_active) {
    return Response.json({ error: { message: 'Invalid API key.' } }, { status: 401, headers: CORS_HEADERS });
  }

  const { data: models } = await supabase
    .from('models')
    .select('public_id')
    .eq('is_enabled', true);

  return Response.json(
    {
      object: 'list',
      data: (models || []).map((m) => ({
        id: m.public_id,
        object: 'model',
        created: 1700000000,
        owned_by: 'proxy',
      })),
    },
    { status: 200, headers: CORS_HEADERS }
  );
};

export const config = {
  path: '/v1/models',
};
