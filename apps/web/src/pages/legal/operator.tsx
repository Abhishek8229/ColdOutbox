/** Who runs the hosted service. Both policy pages read these, so they cannot disagree. */
export const OPERATOR_NAME = 'Abhishek Kumar Tiwari';
export const CONTACT_EMAIL = 'abhishek.tiwari1339@gmail.com';
export const SITE = 'https://coldoutbox.abhishekt.dev';
export const EFFECTIVE_DATE = '2026-12-30';
export const UPDATED_DATE = '2026-12-30';

export function ContactLink() {
  return <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
}
