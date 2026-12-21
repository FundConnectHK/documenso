import { generateHOTP } from 'oslo/otp';

// Use the exact issuance time stored for this recipient, never a moving window of guesses.
export const generateTwoFactorTokenFromEmail = async (secret: Uint8Array, issuedAt: Date) =>
  generateHOTP(secret, issuedAt.getTime());
