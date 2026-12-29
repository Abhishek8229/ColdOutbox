import { describe, expect, it } from 'vitest';
import { parseDraftOutput, type DraftRequest } from '@coldoutbox/core';
import { simulatedDraft } from './ai.ts';

const request: DraftRequest = {
  step: 'initial',
  purpose: 'Portfolio introduction',
  brief: 'I build small web applications.',
  recipient: [{ key: 'first_name', label: 'First name', value: 'Ada' }],
  facts: [],
  samples: [],
  allowedLinks: [],
  websiteLink: true,
  senderName: null,
  threadSubject: null,
};

describe('the simulated writer with website attribution', () => {
  it('carries the placeholder once, in the body, so the draft is accepted', () => {
    const d = simulatedDraft(request);
    expect(d.body.split('{{portfolio_link}}')).toHaveLength(2);
    expect(parseDraftOutput(JSON.stringify(d), request).ok).toBe(true);
  });
});
