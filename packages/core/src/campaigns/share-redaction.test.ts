import { describe, expect, it } from 'vitest';
import { scrubEarlierText, shareValues, type ShareFacts, type ShareSelection } from './share.ts';

const person = (over: Partial<ShareFacts> = {}): ShareFacts => ({
  email: 'jordan@example.test',
  firstName: 'Jordan',
  lastName: null,
  fullName: null,
  title: null,
  company: 'Example Technologies',
  companyDomain: null,
  website: null,
  city: null,
  region: null,
  country: null,
  location: null,
  industry: null,
  category: null,
  companySize: null,
  linkedinUrl: null,
  custom: {},
  ...over,
});

const scrub = (
  text: string,
  r: ShareFacts,
  selection: ShareSelection = { fields: ['first_name', 'company'], extraFields: [] },
) => scrubEarlierText(text, r, shareValues(r, selection)).value;

describe('unshared names in an earlier email', () => {
  it('removes short surnames, also before a possessive', () => {
    for (const name of ['Li', 'Wu', 'Ng', 'Na', 'Jo'])
      expect(scrub(`Dear Ms ${name}, ${name}'s team and ${name}’s plan.`, person({ lastName: name }))).toBe(
        "Dear Ms [not shared], [not shared]'s team and [not shared]’s plan.",
      );
  });

  it('keeps a shared value that contains the name and never cuts into another word', () => {
    expect(
      scrub('Ms Ann, I read about Annex Labs. Annual plans.', person({ lastName: 'Ann', company: 'Annex Labs' })),
    ).toBe('Ms [not shared], I read about Annex Labs. Annual plans.');
    expect(scrub('Dear Li, about Li Industries.', person({ lastName: 'Li', company: 'Li Industries' }))).toBe(
      'Dear [not shared], about Li Industries.',
    );
    expect(scrub('Little Lisbon lies close, Li.', person({ lastName: 'Li' }))).toBe(
      'Little Lisbon lies close, [not shared].',
    );
  });

  it('finds a surname kept only inside the full name', () => {
    expect(scrub('Hello Jordan. Ms Li, welcome.', person({ fullName: 'Jordan Li' }))).toBe(
      'Hello Jordan. Ms [not shared], welcome.',
    );
  });

  it('removes a short name that is also a word, as a name is written', () => {
    expect(scrub('Mr So, we hope to do so. SO', person({ lastName: 'So' }))).toBe(
      'Mr [not shared], we hope to do so. [not shared]',
    );
    expect(scrub('Ms No, there is no cost.', person({ lastName: 'No' }))).toBe('Ms [not shared], there is no cost.');
  });

  it('removes a lowercase surname: after a title, or a particle that ends a name', () => {
    expect(scrub('dear mr so, we hope to do so.', person({ lastName: 'So' }))).toBe(
      'dear mr [not shared], we hope to do so.',
    );
    expect(scrub('hello ms le, de la Cruz.', person({ fullName: 'jordan le' }))).toBe(
      'hello ms [not shared], de la Cruz.',
    );
  });

  it('handles other scripts and accents', () => {
    expect(scrub('尊敬的李女士，你好。', person({ lastName: '李' }))).toBe('尊敬的[not shared]女士，你好。');
    expect(scrub('Привет, Ли! Лица.', person({ lastName: 'Ли' }))).toBe('Привет, [not shared]! Лица.');
    // The record is composed, the text decomposed, and the other way about.
    expect(scrub('Ms Le\u0301, Le\u0301a', person({ lastName: 'L\u00e9' }))).toBe('Ms [not shared], L\u00e9a');
  });

  it('leaves codes from other fields to their own spelling, and an address whole', () => {
    expect(scrub('Offices in IN and in Pune.', person({ country: 'IN' }))).toBe('Offices in [not shared] and in Pune.');
    expect(scrub('Write to jordan.li@example.test today.', person({ lastName: 'Li' }))).toBe(
      'Write to [email removed] today.',
    );
    expect(
      scrub('Dear Mei, hello.', person({ custom: { 'Preferred name': 'Mei' } }), {
        fields: ['first_name'],
        extraFields: [],
      }),
    ).toBe('Dear [not shared], hello.');
  });
});
