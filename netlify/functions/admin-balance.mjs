export default async (req) => {
  const adminSecret = req.headers.get('x-admin-secret');
  if (!adminSecret || adminSecret !== process.env.ADMIN_SECRET) {
    return Response.json({ error: 'Forbidden' }, { status: 403 });
  }

  const res = await fetch(`${process.env.UPSTREAM_BASE_URL}/balance`, {
    headers: { 'Authorization': `Bearer ${process.env.UPSTREAM_API_KEY}` },
  });

  const data = await res.json();
  return Response.json(data, { status: res.status });
};

export const config = {
  path: '/api/admin/balance',
};
