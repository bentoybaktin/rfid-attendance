const assert = require('node:assert/strict');
const test = require('node:test');

process.env.DB_FILE = ':memory:';
process.env.ADMIN_EMAIL = 'monthly-analytics-admin@example.com';
process.env.ADMIN_PASSWORD = 'test-monthly-analytics-admin-password';
process.env.USER_EMAIL = 'monthly-analytics-user@example.com';
process.env.USER_PASSWORD = 'test-monthly-analytics-user-password';
process.env.DEVICE_KEY = 'test-monthly-analytics-device-key';
process.env.AUTH_SECRET = 'test-monthly-analytics-auth-secret-with-enough-entropy';

const { app, appReady } = require('../server');
const { db, ready, setSetting } = require('../db');

test('monthly analytics preserves past attendance for inactive students', async () => {
  await Promise.all([appReady, ready]);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const loginResponse = await fetch(new URL('/api/login', baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: process.env.ADMIN_EMAIL,
        password: process.env.ADMIN_PASSWORD,
      }),
    });
    assert.equal(loginResponse.status, 200);
    const { token } = await loginResponse.json();
    const headers = { Authorization: `Bearer ${token}` };

    await db.prepare(
      'INSERT INTO students(lrn,name,grade,section,active) VALUES(?,?,?,?,?)'
    ).run('987654321031', 'Archived Student', 7, 'A', 0);
    await setSetting('morning_late_time', '08:00');
    await db.prepare(
      `INSERT INTO attendance(student_id,date,status,morning_in)
       SELECT id,?,?,? FROM students WHERE lrn=?`
    ).run('2024-01-02', 'late', '08:01', '987654321031');

    const monthsResponse = await fetch(new URL('/api/analytics-months', baseUrl), { headers });
    assert.equal(monthsResponse.status, 200);
    const { months } = await monthsResponse.json();
    assert.ok(months.includes('2024-01'));

    const reportResponse = await fetch(
      new URL('/api/analytics-monthly?month=2024-01', baseUrl),
      { headers }
    );
    assert.equal(reportResponse.status, 200);
    const report = await reportResponse.json();
    assert.equal(report.students.length, 1);
    assert.equal(report.students[0].display_name, 'Archived Student');
    assert.equal(report.students[0].late, 1);
    assert.deepEqual(
      report.students[0].days.find((day) => day.day === 2),
      { day: 2, status: 'late' }
    );

    const sectionResponse = await fetch(
      new URL('/api/analytics-monthly?month=2024-01&cls=7%3A%3AA', baseUrl),
      { headers }
    );
    assert.equal(sectionResponse.status, 200);
    assert.equal((await sectionResponse.json()).students.length, 1);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await db.close();
  }
});
