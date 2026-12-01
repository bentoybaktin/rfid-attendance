const base = 'http://localhost:3000';

async function main() {
  const login = await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'admin@jhs.local', password: 'admin123' }),
  });
  if (!login.ok) throw new Error('login failed: ' + login.status);
  const { token } = await login.json();
  const headers = { Authorization: 'Bearer ' + token };

  const students = await (await fetch(base + '/api/students', { headers })).json();
  console.log('students:', students.length);

  const monthsRes = await fetch(base + '/api/analytics-months', { headers });
  console.log('months status:', monthsRes.status);
  const months = await monthsRes.json();
  console.log('months:', JSON.stringify(months));

  const month = new Date().toISOString().slice(0, 7);
  const res = await fetch(base + '/api/analytics-monthly?month=' + month, { headers });
  console.log('monthly status:', res.status);
  const data = await res.json();
  console.log('totals:', JSON.stringify(data.totals));
  console.log('total_school_days:', data.total_school_days);
  console.log('rows:', (data.students || []).length);
  if (data.students && data.students[0]) {
    const first = data.students[0];
    console.log('first student:', JSON.stringify({
      index: first.index,
      name: first.display_name,
      present: first.present,
      late: first.late,
      half_day: first.half_day,
      absent: first.absent,
      days: first.days,
    }));
  }
}

main().catch((error) => {
  console.error('FAILED:', error.message);
  process.exit(1);
});
