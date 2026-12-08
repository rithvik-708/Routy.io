# business-days

All dates are "YYYY-MM-DD" strings and all date arithmetic is in UTC.

- `isBusinessDay(date, holidays = [])`: false on Saturdays, Sundays and dates listed in `holidays`.
- `addBusinessDays(date, n, holidays = [])`:
  - n > 0: move forward one calendar day at a time, counting only business days, until n have been counted.
  - n < 0: the same, backwards.
  - n = 0: return `date` itself if it is a business day, otherwise the next business day after it.
  - n must be an integer (otherwise RangeError). An invalid date string (not exactly YYYY-MM-DD) throws TypeError.
- Returned dates are always zero-padded "YYYY-MM-DD".
