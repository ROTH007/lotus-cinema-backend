// Has this showtime started? Booking is closed from the start time on.
// show_date and start_time are text, meaning Phnom Penh wall time (UTC+7, no DST). showStart turns
// them into an absolute instant, and Date.now() is one too, so the server's time zone does not matter.
const { showStart } = require('../kiosk/judge');

const SHOWTIME_STARTED = 'SHOWTIME_STARTED';
const SHOWTIME_STARTED_MESSAGE = 'ការបញ្ចាំងនេះបានចាប់ផ្ដើមហើយ។ សូមជ្រើសរើសម៉ោងផ្សេង។';

// An unreadable date or time counts as started (fail closed).
function hasStarted(showtime, now = Date.now()) {
  const start = showStart(String(showtime.show_date), String(showtime.start_time));
  return start === null || now >= start;
}

module.exports = { hasStarted, SHOWTIME_STARTED, SHOWTIME_STARTED_MESSAGE };
