export const API_TOKEN_EXPIRATIONS = ['ONE_DAY', 'ONE_WEEK', 'ONE_MONTH', 'THREE_MONTHS'] as const;

export const API_TOKEN_LIFETIME_DAYS = {
  ONE_DAY: 1,
  ONE_WEEK: 7,
  ONE_MONTH: 30,
  THREE_MONTHS: 90,
} as const satisfies Record<(typeof API_TOKEN_EXPIRATIONS)[number], number>;
