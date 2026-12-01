const assert = require('node:assert/strict');
const test = require('node:test');

process.env.DB_FILE = ':memory:';
process.env.ADMIN_EMAIL = 'weekly-absence-admin@example.com';
process.env.ADMIN_PASSWORD = 'test-weekly-absence-admin-password';
process.env.USER_EMAIL = 'weekly-absence-user@example.com';
process.env.USER_PASSWORD = 'test-weekly-absence-user-password';
process.env.DEVICE_KEY = 'test-weekly-absence-device-key';
process.env.AUTH_SECRET = 'test-weekly-absence-auth-secret-with-enough-entropy';

const { app, appReady } = require('../server');
const { addDays, db, holidaySet, nowManila, ready, setSetting } = require('../db');

test('weekly absence analytics counts absent student-days on school days only', async () => {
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
    ).run('987654321021', 'Active Student', 7, 'A', 1);
    await db.prepare(
      'INSERT INTO students(lrn,name,grade,section,active) VALUES(?,?,?,?,?)'
    ).run('987654321023', 'Late Student', 7, 'A', 1);
    await db.prepare(
      'INSERT INTO students(lrn,name,grade,section,active) VALUES(?,?,?,?,?)'
    ).run('987654321022', 'Inactive Student', 7, 'A', 0);
    await setSetting('morning_late_time', '08:00');

    const today = nowManila().date;
    const currentMonday = addDays(today, -((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7));
    const firstWeekStart = addDays(currentMonday, -7 * 7);
    const endDate = addDays(today, -1);
    const holidays = await holidaySet();
    let attendedDate = null;
    let secondSchoolDate = null;
    let schoolDays = 0;
    for (let day = 0; day < 5; day++) {
      const date = addDays(firstWeekStart, day);
      if (date > endDate || holidays.has(date)) continue;
      schoolDays++;
      if (!attendedDate) attendedDate = date;
      else if (!secondSchoolDate) secondSchoolDate = date;
    }
    assert.ok(secondSchoolDate, 'oldest displayed week should contain two school days');
    await db.prepare(
      'INSERT INTO attendance(student_id,date,status,morning_in) SELECT id,?,?,? FROM students WHERE lrn=?'
    ).run(attendedDate, 'present', '08:00', '987654321021');
    await db.prepare(
      'INSERT INTO attendance(student_id,date,status,morning_in) SELECT id,?,?,? FROM students WHERE lrn=?'
    ).run(attendedDate, 'late', '08:01', '987654321023');
    await db.prepare(
      'INSERT INTO attendance(student_id,date,status,morning_in,afternoon_in) SELECT id,?,?,?,? FROM students WHERE lrn=?'
    ).run(secondSchoolDate, 'present', '07:59', '13:00', '987654321021');
    await setSetting('afternoon_late_time', '12:00');

    const response = await fetch(new URL('/api/weekly-absences', baseUrl), { headers });
    assert.equal(response.status, 200);
    const { weeks } = await response.json();
    assert.equal(weeks.length, 8);
    assert.equal(weeks[0].week_start, firstWeekStart);
    assert.equal(weeks[0].week_end, addDays(firstWeekStart, 6));
    assert.equal(weeks[0].absent_student_days, schoolDays * 2 - 3);
    assert.equal(weeks[0].on_time_student_days, 1);
    assert.equal(weeks[0].late_student_days, 2);
  } finally {
    await new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
    await db.close();
  }
});
