/** Accepted expressions and their matching minute values in clock order. */
export const acceptedCronExpressions: readonly (readonly [string, readonly number[]])[] = [
  ['1,5-10 * * * *', [1, 5, 6, 7, 8, 9, 10]],
  ['0-20/5,40 * * * *', [0, 5, 10, 15, 20, 40]],
  ['45,15,30,0 * * * *', [0, 15, 30, 45]],
  ['25,*/15,15 * * * *', [0, 15, 25, 30, 45]],
  ['4,*/60 * * * *', [0, 4]],
  ['*,1 * * * *', Array.from({ length: 60 }, (_, minute) => minute)],
];

/** Refused expressions and the field named by each error. */
export const refusedCronExpressions: readonly (readonly [string, string])[] = [
  ['0/15 * * * *', 'minute'],
  ['1,0/15 * * * *', 'minute'],
  ['5abc * * * *', 'minute'],
  ['1,5abc * * * *', 'minute'],
  ['1,,5 * * * *', 'minute'],
  [',5 * * * *', 'minute'],
  ['5, * * * *', 'minute'],
  ['1,10-5 * * * *', 'minute'],
  ['1,20-0/5 * * * *', 'minute'],
  ['1,0-20/0 * * * *', 'minute'],
  ['1,*/0 * * * *', 'minute'],
  ['1,60 * * * *', 'minute'],
  ['1,50-60/5 * * * *', 'minute'],
  ['* 1,24 * * *', 'hour'],
  ['* * 1,0-3 * *', 'day of month'],
  ['* * * 2,13 *', 'month'],
  ['* * * * 1,7', 'day of week'],
  ['* * * *', 'expression'],
];

/** Consecutive matching UTC times strictly after each start. */
export const cronRunSequences: readonly (readonly [string, string, readonly string[]])[] = [
  [
    '45,15,30,0 * * * *',
    '2026-01-01T12:01:00Z',
    ['12:15', '12:30', '12:45', '13:00', '13:15'].map((time) => `2026-01-01T${time}:00Z`),
  ],
  [
    '0-20/5,40 23,0 * * *',
    '2026-01-01T23:15:00Z',
    [
      '2026-01-01T23:20:00Z',
      '2026-01-01T23:40:00Z',
      '2026-01-02T00:00:00Z',
      '2026-01-02T00:05:00Z',
      '2026-01-02T00:10:00Z',
    ],
  ],
  [
    '0 0 1,* * 2,5-6',
    '2026-01-01T12:00:00Z',
    ['2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z', '2026-01-06T00:00:00Z'],
  ],
];
