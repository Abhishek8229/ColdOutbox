import type { EmailStructure, StructureCategory, StructureStep } from './writing.ts';

/**
 * Predefined email structures (final revamp, round 2), stored as data so the
 * library can grow without new screens. Each one is a different approach,
 * not a reworded copy. {{placeholders}} are filled from lead fields;
 * [[writing notes]] say what belongs there and must be replaced before
 * approval, so a structure never sends invented facts about the sender or the
 * recipient. Signatures use sender placeholders, filled by the mailbox that sends.
 */

export interface PresetStructure extends EmailStructure {
  id: string;
}

// Plain, so a new campaign's signature never blocks approval; people add their own links and details.
const SIGNATURE = 'Best regards,\n{{sender_name}}';

/** A short final follow-up per category, used as Follow-up 2. */
const FINAL: Record<StructureCategory, StructureStep> = {
  job: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nI will leave it here so I do not crowd your inbox. If a role on your team fits my background later, I would be glad to hear from you, and if someone else handles hiring, a pointer would be much appreciated.\n\nThank you for your time.',
  },
  product_sales: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nI will close the loop here. If [[the problem your product solves]] becomes a priority for {{company|your team}}, I would be happy to show you how it works in a short call.\n\nThanks for reading.',
  },
  service_sales: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nLast note from me. If you ever need help with [[the service you offer]], feel free to reply here and I will share a few ideas specific to {{company|your team}}.\n\nAll the best.',
  },
  freelancing: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nI will stop following up after this one. If a project comes up where an extra pair of hands on [[your skill]] would help, I would be happy to talk.\n\nThanks for your time.',
  },
  networking: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nNo worries if now is not a good time. I would still value your perspective whenever it suits you, even a short reply.\n\nThank you.',
  },
  partnerships: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nClosing the loop on my earlier note. If a partnership around [[the shared opportunity]] becomes relevant for {{company|your team}}, I would be glad to pick this up.\n\nBest wishes.',
  },
  general: {
    subject: '',
    body: 'Hi {{first_name|there}},\n\nI will leave it here. If this becomes relevant later, just reply to this email and I will pick it up.\n\nThanks for your time.',
  },
};

type Seed = Omit<PresetStructure, 'followUps' | 'signature'> & { followUp: string };

const SEEDS: Seed[] = [
  // Job outreach
  {
    id: 'job-direct-enquiry',
    category: 'job',
    name: 'Direct job enquiry',
    description: 'Ask plainly about suitable roles, with one line on your fit.',
    subject: 'Engineering roles at {{company}}',
    body: 'Hi {{first_name|there}},\n\nI am [[your name, degree or current role]] and I am looking for [[the kind of role you want]]. I would like to ask whether {{company|your team}} has, or expects to have, an opening that fits.\n\n[[One sentence on your most relevant skill or experience]].\n\nWould you be the right person to ask, or could you point me to them?',
    followUp:
      'Hi {{first_name|there}},\n\nA quick follow-up on my note about roles at {{company|your company}}. I am happy to share my resume or answer any questions if that helps.',
  },
  {
    id: 'job-project-led',
    category: 'job',
    name: 'Project-led introduction',
    description: 'Lead with one project that shows what you can do.',
    subject: 'Interest in engineering opportunities at {{company}}',
    body: 'Hi {{first_name|there}},\n\nI am [[your name and a one-line introduction]].\n\n[[A relevant, factual observation about {{company}}, only if you know it]]\n\nRecently I built [[your most relevant project: what it does, the stack and one concrete result]]. Work like this is why I am interested in [[the team or area at {{company}}]].\n\nWould you be open to a short conversation about opportunities on your team?',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up on my earlier email. If it is useful, I can share a short walkthrough of [[your project]] or the code behind it.',
  },
  {
    id: 'job-skills-alignment',
    category: 'job',
    name: 'Skills and company alignment',
    description: 'Match two or three of your skills to what the company does.',
    subject: '{{title|Your team}} and my background in [[your main skill]]',
    body: 'Hi {{first_name|there}},\n\n{{company|Your company}} works on [[what the company does, from a fact you checked]], which lines up closely with what I have been learning and building:\n\n- [[Skill or experience 1]]\n- [[Skill or experience 2]]\n\nI would love to contribute to work like this as [[the role you want]]. Is there someone on the team I could speak with about current or upcoming roles?',
    followUp:
      'Hi {{first_name|there}},\n\nJust bringing my note back to the top of your inbox. I would be glad to send examples of my work in [[your main skill]].',
  },
  {
    id: 'job-referral-request',
    category: 'job',
    name: 'Referral request',
    description: 'Ask an employee for advice or a referral, politely and briefly.',
    subject: 'Quick question about joining {{company}}',
    body: 'Hi {{first_name|there}},\n\nI came across your profile while learning about {{company|your company}}. I am [[your short introduction]] and I am applying for [[the role, or the kind of role]].\n\nWould you be comfortable sharing what the team values in candidates, or referring me if you think I am a fit? I am happy to send my resume first so you can decide.\n\nThank you either way.',
    followUp:
      'Hi {{first_name|there}},\n\nI know referrals are a big ask, so no pressure at all. Even a one-line tip about applying to {{company|your company}} would help a lot.',
  },
  {
    id: 'job-recruiter-short',
    category: 'job',
    name: 'Short recruiter introduction',
    description: 'Four lines for recruiters who read many emails a day.',
    subject: '[[Role]] candidate: [[your strongest qualification]]',
    body: 'Hi {{first_name|there}},\n\nI am [[your name]], [[your degree or current role]], interested in [[role]] positions at {{company|your company}}.\n\nHighlights: [[two short, factual highlights]].\n\nCould I send my resume for current or upcoming openings?',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up briefly. I can share my resume and availability whenever it is convenient.',
  },
  {
    id: 'job-value-first',
    category: 'job',
    name: 'Value-first introduction',
    description: 'Offer something useful first, such as a small idea or fix.',
    subject: 'An idea for {{company}}',
    body: 'Hi {{first_name|there}},\n\nWhile looking at [[something public of theirs: product, docs, open-source repo]], I noticed [[a specific, verifiable observation]]. I put together [[a small, concrete idea or fix]] that might help.\n\nI am [[your short introduction]] and I enjoy this kind of work. If it is useful, I would be glad to share it and hear whether your team is hiring for [[the role]].',
    followUp:
      'Hi {{first_name|there}},\n\nHappy to send over the [[idea or fix]] I mentioned, no strings attached. Would that be useful?',
  },
  // Product sales
  {
    id: 'product-problem-first',
    category: 'product_sales',
    name: 'Problem first',
    description: 'Name a common problem, then how the product solves it.',
    subject: '[[The problem]] at {{company}}',
    body: 'Hi {{first_name|there}},\n\nTeams like {{company|yours}} often [[describe the problem in their words]]. [[Product name]] helps by [[the main way it solves it]].\n\n[[One proof point you can stand behind]]\n\nWould it be worth a 15-minute look to see whether it fits?',
    followUp:
      'Hi {{first_name|there}},\n\nSharing one more detail in case it helps: [[a specific feature or result]]. Happy to show it in a short demo.',
  },
  {
    id: 'product-role-relevance',
    category: 'product_sales',
    name: 'Role relevance',
    description: 'Speak to the recipient’s role and its daily pressures.',
    subject: 'For {{title|your team}} at {{company}}',
    body: 'Hi {{first_name|there}},\n\nAs {{title|someone in your role}}, you are probably responsible for [[the outcome they own]]. [[Product name]] gives people in your position [[the specific benefit]] without [[the usual cost or effort]].\n\nIs this something you are working on this quarter?',
    followUp:
      'Hi {{first_name|there}},\n\nA quick follow-up: if [[the outcome]] is not a priority right now, would someone else on the team be better to talk to?',
  },
  {
    id: 'product-customer-story',
    category: 'product_sales',
    name: 'Customer story',
    description: 'Share a short, real result from a similar customer.',
    subject: 'How [[a similar customer]] [[achieved a result]]',
    body: 'Hi {{first_name|there}},\n\n[[A similar customer you are allowed to name]] was dealing with [[their problem]]. After using [[product name]], they [[a real, measured result]].\n\n{{company|Your team}} looks similar in [[one honest similarity]]. Would you like to see how they set it up?',
    followUp: 'Hi {{first_name|there}},\n\nHappy to share the full story of how [[the customer]] got there, if useful.',
  },
  {
    id: 'product-trial-offer',
    category: 'product_sales',
    name: 'Trial invitation',
    description: 'Low-commitment invitation to try the product.',
    subject: 'Try [[product name]] at {{company}}',
    body: 'Hi {{first_name|there}},\n\nIf [[the problem]] slows your team down, [[product name]] might help: [[one-sentence description]].\n\nYou can try it [[trial terms, exactly as offered]]. If you would rather see it first, I can walk you through it in 15 minutes.',
    followUp:
      'Hi {{first_name|there}},\n\nChecking whether a trial would be useful for {{company|your team}}. I can set it up so it takes minutes, not hours.',
  },
  {
    id: 'product-short-question',
    category: 'product_sales',
    name: 'One short question',
    description: 'A two-line email that asks a single qualifying question.',
    subject: 'Quick question, {{first_name|there}}',
    body: 'Hi {{first_name|there}},\n\nHow does {{company|your team}} handle [[the task your product improves]] today?\n\nI ask because [[product name]] [[the one-line benefit]], and I would like to know whether it is worth showing you.',
    followUp:
      'Hi {{first_name|there}},\n\nJust following up on my question about [[the task]]. Even a one-word answer helps.',
  },
  // Service sales
  {
    id: 'service-audit-offer',
    category: 'service_sales',
    name: 'Free review offer',
    description: 'Offer a small, concrete review before any commitment.',
    subject: 'A quick review for {{company}}',
    body: 'Hi {{first_name|there}},\n\nI help [[type of company]] with [[the service]]. I would be happy to do a short, free review of [[what you would review]] for {{company|your team}} and send you [[what they receive]].\n\nNo call needed unless you want one. Should I go ahead?',
    followUp:
      'Hi {{first_name|there}},\n\nThe offer stands: a short review of [[what you would review]], sent by email. Just reply "yes" if it would help.',
  },
  {
    id: 'service-outcome',
    category: 'service_sales',
    name: 'Outcome focused',
    description: 'Lead with the result you deliver and how you get there.',
    subject: '[[The outcome]] for {{company}}',
    body: 'Hi {{first_name|there}},\n\nI help teams like {{company|yours}} [[the outcome you deliver]] through [[how you deliver it]].\n\n[[One recent, factual example]]\n\nWould a short call to see whether this fits your plans be useful?',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up with one detail: [[how a typical engagement works]]. Happy to answer questions by email too.',
  },
  {
    id: 'service-observation',
    category: 'service_sales',
    name: 'Specific observation',
    description: 'Start from something you noticed and could improve.',
    subject: 'Noticed something on {{company_domain|your site}}',
    body: 'Hi {{first_name|there}},\n\nWhile looking at [[where you looked]], I noticed [[a specific, verifiable observation]]. Fixing it could [[the likely benefit]].\n\nThis is the kind of work I do: [[your service in one line]]. Would you like a few notes on how I would approach it?',
    followUp:
      'Hi {{first_name|there}},\n\nHappy to send the notes on [[the observation]] at no cost. Would that be helpful?',
  },
  {
    id: 'service-case-study',
    category: 'service_sales',
    name: 'Case study',
    description: 'Show one past project with the before and after.',
    subject: 'How we helped [[a client]] with [[the challenge]]',
    body: 'Hi {{first_name|there}},\n\nFor [[a client you may name]], we [[what you did]]. Before: [[the situation]]. After: [[the measured result]].\n\nIf {{company|your team}} is facing something similar, I would be glad to share how we approached it.',
    followUp:
      'Hi {{first_name|there}},\n\nI can send the full case study if you would like to read it at your own pace.',
  },
  {
    id: 'service-local-intro',
    category: 'service_sales',
    name: 'Simple introduction',
    description: 'A friendly, plain introduction to what you offer.',
    subject: 'Introduction: [[your service]]',
    body: 'Hi {{first_name|there}},\n\nMy name is [[your name]] and I run [[your business]], offering [[your service]] for [[who you serve]].\n\nIf {{company|your team}} ever needs help with [[the typical need]], I would be happy to talk. Would it be all right if I shared a short overview?',
    followUp: 'Hi {{first_name|there}},\n\nJust a brief follow-up in case my earlier note got buried.',
  },
  // Freelancing
  {
    id: 'freelance-portfolio',
    category: 'freelancing',
    name: 'Portfolio-led pitch',
    description: 'Point to one or two pieces of your work that fit.',
    subject: '[[Your skill]] help for {{company}}',
    body: 'Hi {{first_name|there}},\n\nI am a freelance [[your role]] and I work mostly on [[your niche]]. Two recent pieces that may be relevant to {{company|your team}}:\n\n- [[Project 1 and its result]]\n- [[Project 2 and its result]]\n\nIf you have overflow work or an upcoming project, I would be glad to help.',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up in case extra help on [[your skill]] would be useful this month. I can start with a small task so you can judge the fit.',
  },
  {
    id: 'freelance-availability',
    category: 'freelancing',
    name: 'Availability notice',
    description: 'Tell them you have capacity and what you can take on.',
    subject: 'Available for [[type of work]] from [[date]]',
    body: 'Hi {{first_name|there}},\n\nI have capacity for [[type of work]] from [[date]] and thought of {{company|your team}} because [[an honest reason]].\n\nI usually help with [[the tasks you take on]]. Would it be useful to keep me in mind for upcoming work?',
    followUp: 'Hi {{first_name|there}},\n\nA quick reminder that I still have time available from [[date]].',
  },
  {
    id: 'freelance-small-project',
    category: 'freelancing',
    name: 'Small first project',
    description: 'Propose a small, well-defined first task.',
    subject: 'A small [[type of work]] idea for {{company}}',
    body: 'Hi {{first_name|there}},\n\nI would like to propose a small first project: [[a specific, scoped task]]. It would take about [[time]] and would give {{company|your team}} [[the benefit]].\n\nIf it goes well, we can talk about more. Would you be open to it?',
    followUp:
      'Hi {{first_name|there}},\n\nHappy to adjust the scope of [[the task]] to whatever is most useful for you.',
  },
  {
    id: 'freelance-agency-partner',
    category: 'freelancing',
    name: 'Agency overflow partner',
    description: 'Offer to support an agency when they are busy.',
    subject: 'Overflow [[your skill]] support for {{company}}',
    body: 'Hi {{first_name|there}},\n\nAgencies often need reliable help when projects pile up. I am a freelance [[your role]] who can work under your brand on [[types of tasks]], with [[your working terms]].\n\nWould it help to have someone like me on your list for busy periods?',
    followUp: 'Hi {{first_name|there}},\n\nI can share references from past agency work if that would help you decide.',
  },
  {
    id: 'freelance-referral',
    category: 'freelancing',
    name: 'Mutual context',
    description: 'Mention a real shared community, event or connection.',
    subject: 'From [[the shared community or event]]',
    body: 'Hi {{first_name|there}},\n\nWe are both part of [[the real shared community, event or connection]]. I am a freelance [[your role]] focusing on [[your niche]].\n\nI would be glad to help {{company|your team}} if you ever need [[your service]]. Would a short chat be welcome?',
    followUp: 'Hi {{first_name|there}},\n\nJust following up on my note from [[the shared context]].',
  },
  // Networking
  {
    id: 'network-advice',
    category: 'networking',
    name: 'Ask for advice',
    description: 'Ask one thoughtful question about their experience.',
    subject: 'A question about your work at {{company}}',
    body: 'Hi {{first_name|there}},\n\nI am [[your short introduction]] and I am learning about [[the field]]. Your work as {{title|part of the team}} at {{company|your company}} stood out to me because [[an honest reason]].\n\nIf you have a moment, I would love to hear [[one specific question]].',
    followUp:
      'Hi {{first_name|there}},\n\nI know you are busy, so even a short reply to my question about [[topic]] would mean a lot.',
  },
  {
    id: 'network-coffee-chat',
    category: 'networking',
    name: 'Short call request',
    description: 'Ask for 15 minutes with a clear reason.',
    subject: '15 minutes to learn from you?',
    body: 'Hi {{first_name|there}},\n\nI am [[your short introduction]]. I would really value 15 minutes to hear how you approached [[the topic]] at {{company|your company}}.\n\nI am flexible on time and happy to keep it short. Would that work for you?',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up on my request for a short call. If a call is hard to fit in, I would be equally grateful for a reply by email.',
  },
  {
    id: 'network-shared-interest',
    category: 'networking',
    name: 'Shared interest',
    description: 'Connect over a topic you both genuinely care about.',
    subject: 'Fellow [[shared interest]] enthusiast',
    body: 'Hi {{first_name|there}},\n\nI noticed [[where you saw their interest: a talk, post or project]] and wanted to say [[a genuine, specific comment]].\n\nI have been working on [[your related work]]. I would enjoy staying in touch and swapping notes on [[the topic]].',
    followUp: 'Hi {{first_name|there}},\n\nNo need for a long reply. I just wanted to keep the conversation open.',
  },
  {
    id: 'network-thank-you',
    category: 'networking',
    name: 'Thank-you note',
    description: 'Thank them for something specific they shared or made.',
    subject: 'Thank you for [[what they shared]]',
    body: 'Hi {{first_name|there}},\n\nI wanted to thank you for [[the specific talk, article or project]]. [[What you learned or applied from it]].\n\nIf you are open to it, I would love to ask you one follow-up question about [[topic]].',
    followUp:
      'Hi {{first_name|there}},\n\nThanks again for [[what they shared]]. My question still stands whenever you have a moment.',
  },
  {
    id: 'network-introduction-request',
    category: 'networking',
    name: 'Introduction request',
    description: 'Ask for an introduction to someone specific.',
    subject: 'Could you introduce me to [[person or team]]?',
    body: 'Hi {{first_name|there}},\n\nI am [[your short introduction]]. I am hoping to connect with [[the person or team]] at {{company|your company}} about [[the reason]].\n\nWould you be comfortable making an introduction? I can send a short blurb you can forward, so it takes you less than a minute.',
    followUp: 'Hi {{first_name|there}},\n\nI am happy to send the short blurb if that makes the introduction easier.',
  },
  // Partnerships
  {
    id: 'partner-mutual-benefit',
    category: 'partnerships',
    name: 'Mutual benefit',
    description: 'Explain what both sides gain in plain terms.',
    subject: '{{company}} and [[your company]]: a possible fit',
    body: 'Hi {{first_name|there}},\n\nI lead [[your role]] at [[your company]]. We [[what you do]], and {{company|your company}} [[what they do, from a fact you checked]].\n\nI think there is a fit: you could [[their benefit]], and we would [[your benefit]]. Would you be open to a short call to explore it?',
    followUp:
      'Hi {{first_name|there}},\n\nFollowing up on the partnership idea. Happy to put a one-page outline together first if that is easier.',
  },
  {
    id: 'partner-integration',
    category: 'partnerships',
    name: 'Integration proposal',
    description: 'Propose connecting two products for shared users.',
    subject: 'Integrating [[your product]] with {{company}}',
    body: 'Hi {{first_name|there}},\n\n[[A real signal that your users need this, e.g. requests you received]]. An integration between [[your product]] and {{company|your product}} would let users [[the combined benefit]].\n\nWe can [[what you would build or contribute]]. Would you like to discuss it?',
    followUp:
      'Hi {{first_name|there}},\n\nHappy to share a short technical outline of the integration if that helps the conversation.',
  },
  {
    id: 'partner-co-marketing',
    category: 'partnerships',
    name: 'Co-marketing idea',
    description: 'Suggest one specific joint piece of content or event.',
    subject: 'A joint [[webinar, guide or event]] idea',
    body: 'Hi {{first_name|there}},\n\nOur audiences overlap in [[how they overlap]]. I would like to suggest a joint [[format]] on [[topic]], where we would handle [[your part]] and {{company|your team}} could [[their part]].\n\nIs co-marketing something you do?',
    followUp:
      'Hi {{first_name|there}},\n\nIf the timing is not right, I am happy to revisit the [[format]] idea next quarter.',
  },
  {
    id: 'partner-referral',
    category: 'partnerships',
    name: 'Referral partnership',
    description: 'Offer to send each other suitable customers.',
    subject: 'Referring customers between our teams',
    body: 'Hi {{first_name|there}},\n\nWe regularly meet [[type of customer]] who need [[what {{company}} offers]], and I suspect you meet people who need [[what you offer]].\n\nWould a simple referral arrangement make sense? I can outline how it could work.',
    followUp: 'Hi {{first_name|there}},\n\nA quick follow-up on the referral idea. Happy to start informally.',
  },
  {
    id: 'partner-community',
    category: 'partnerships',
    name: 'Community or sponsorship',
    description: 'Invite them to support or join a community effort.',
    subject: 'Inviting {{company}} to [[the community or event]]',
    body: 'Hi {{first_name|there}},\n\nI organise [[the community, event or project]], which brings together [[who takes part]]. Given {{company|your company}}’s work on [[their area]], I thought you might be interested in [[the specific way to take part]].\n\nShall I send the details?',
    followUp:
      'Hi {{first_name|there}},\n\nSharing a quick reminder about [[the community or event]]. Happy to answer any questions.',
  },
  // General outreach
  {
    id: 'general-introduction',
    category: 'general',
    name: 'Plain introduction',
    description: 'Who you are, why you are writing, and one question.',
    subject: 'Introduction from [[your name]]',
    body: 'Hi {{first_name|there}},\n\nI am [[your short introduction]] and I am reaching out because [[the reason, specific to them]].\n\n[[What you would like from them, in one sentence]]',
    followUp: 'Hi {{first_name|there}},\n\nJust bringing my earlier note back up in case it got buried.',
  },
  {
    id: 'general-request',
    category: 'general',
    name: 'Specific request',
    description: 'Ask for one clear thing and make it easy to say yes.',
    subject: 'A quick request',
    body: 'Hi {{first_name|there}},\n\nI wanted to ask whether you could [[the specific request]]. It would help me [[why it matters]].\n\nIf it is easier, [[a smaller alternative]] would also be great.',
    followUp: 'Hi {{first_name|there}},\n\nFollowing up on my request. I understand if it is not possible.',
  },
  {
    id: 'general-feedback',
    category: 'general',
    name: 'Feedback request',
    description: 'Ask for their opinion on something you made.',
    subject: 'Your view on [[what you made]]?',
    body: 'Hi {{first_name|there}},\n\nI have been working on [[what you made]] for [[who it is for]]. Given your experience as {{title|someone in the field}}, your honest opinion would be very valuable.\n\nCould I send you a short summary to look at?',
    followUp: 'Hi {{first_name|there}},\n\nEven a sentence or two of feedback would help me a lot.',
  },
  {
    id: 'general-event-invite',
    category: 'general',
    name: 'Invitation',
    description: 'Invite them to an event, session or community.',
    subject: 'Invitation: [[event name]]',
    body: 'Hi {{first_name|there}},\n\nI would like to invite you to [[event name]] on [[date]], where [[what happens]]. I thought of you because [[an honest reason]].\n\nWould you like me to save you a spot?',
    followUp: 'Hi {{first_name|there}},\n\nA short reminder about [[event name]] on [[date]].',
  },
  {
    id: 'general-reconnect',
    category: 'general',
    name: 'Reconnect',
    description: 'Get back in touch after a real earlier contact.',
    subject: 'Reconnecting after [[where you met or spoke]]',
    body: 'Hi {{first_name|there}},\n\nWe [[how you actually met or spoke before]]. Since then, [[a relevant update about you]].\n\nI would love to catch up and hear how things are going at {{company|your company}}.',
    followUp: 'Hi {{first_name|there}},\n\nNo rush at all. I would just be glad to reconnect.',
  },
];

export const PRESET_STRUCTURES: readonly PresetStructure[] = SEEDS.map(({ followUp, ...s }): PresetStructure => ({
  ...s,
  signature: SIGNATURE,
  followUps: [{ subject: '', body: followUp }, FINAL[s.category]],
}));

export const presetById = (id: string): PresetStructure | undefined => PRESET_STRUCTURES.find((p) => p.id === id);
