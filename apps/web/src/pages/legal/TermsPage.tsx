import { Link } from 'react-router';
import { LegalLayout, type LegalSection } from './LegalLayout.tsx';
import { ContactLink, EFFECTIVE_DATE, OPERATOR_NAME, SITE, UPDATED_DATE } from './operator.tsx';

const SECTIONS: LegalSection[] = [
  {
    id: 'agreement',
    title: 'About these Terms',
    body: (
      <>
        <p>
          ColdOutbox is a cold outreach tool built and run by {OPERATOR_NAME}, an individual developer (“we”, “us”).
          These Terms apply to the hosted service at <a href={SITE}>{SITE}</a>.
        </p>
        <p>
          By using it you agree to these Terms. Our <Link to="/privacy">Privacy Policy</Link> explains how your data is
          handled.
        </p>
      </>
    ),
  },
  {
    id: 'the-service',
    title: 'What you can use today',
    body: (
      <>
        <h3>Switched on</h3>
        <ul>
          <li>Google sign-in and workspaces.</li>
          <li>Importing and managing leads.</li>
          <li>Creating campaigns and writing messages, by hand or with your own external AI tool.</li>
          <li>Approving messages and simulating a campaign.</li>
          <li>DNS checks on email domains.</li>
          <li>Connecting Google Workspace and Microsoft 365 mailboxes to read your outreach conversations.</li>
          <li>Blocklist checks with your own HetrixTools account, when you open or refresh them.</li>
          <li>Website attribution links, and statistics from your own Simple Analytics account.</li>
        </ul>
        <p>
          A simulation is an estimate and sends nothing. Sending is switched off on the hosted service, so a campaign
          cannot be launched yet. When it is switched on, you approve the messages and confirm the launch yourself;
          nothing starts by itself.
        </p>
        <h3>Not switched on yet</h3>
        <ul>
          <li>Sending email: campaigns, manual emails, replies, follow-ups and placement tests.</li>
          <li>Built-in AI, company research and Google Postmaster Tools.</li>
          <li>Payments and trial credits.</li>
        </ul>
        <p>
          Using ColdOutbox manually is free and we take no payment today. If paid features are added, you will see the
          price before you choose to pay. Services you connect with your own account may charge you.
        </p>
      </>
    ),
  },
  {
    id: 'your-account',
    title: 'Your account',
    body: (
      <>
        <p>Anyone with a Google account who can lawfully agree to these Terms may use ColdOutbox.</p>
        <ul>
          <li>Keep your Google account secure. You are responsible for what happens through your account.</li>
          <li>Workspace owners choose who joins and what each person can do.</li>
          <li>Send an invitation link only to the person you invited.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'acceptable-use',
    title: 'Acceptable use',
    body: (
      <>
        <p>Please do not use ColdOutbox to:</p>
        <ul>
          <li>send spam, scams, phishing or malware;</li>
          <li>harass, threaten or deceive people, or pretend to be someone else;</li>
          <li>store or send unlawful content, or content you have no right to use;</li>
          <li>add tracking pixels, tracking links or fake engagement;</li>
          <li>access other people’s data, or attack, overload or get around the service’s protections.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'responsible-outreach',
    title: 'Responsible outreach',
    body: (
      <>
        <p>Cold outreach works best when it is relevant and honest. When you contact people:</p>
        <ul>
          <li>have their permission or another lawful reason to write to them;</li>
          <li>use your real identity and an honest subject line;</li>
          <li>do not use scraped or purchased lists;</li>
          <li>stop when someone asks you to.</li>
        </ul>
        <p>
          You are responsible for following the anti-spam and privacy laws that apply to you and your recipients, such
          as CAN-SPAM, GDPR or India’s data protection law. Some require consent before you send.
        </p>
      </>
    ),
  },
  {
    id: 'provider-rules',
    title: 'Email provider rules and sending limits',
    body: (
      <>
        <p>
          When sending is switched on, your email provider’s rules apply too. Gmail and Google Workspace do not allow
          spam or unsolicited commercial mail under the{' '}
          <a href="https://www.google.com/gmail/about/policy/" rel="noopener noreferrer">
            Gmail Program Policies
          </a>
          , even where a law would allow the message.
        </p>
        <ul>
          <li>Personal Gmail and Outlook.com mailboxes cannot be connected for sending.</li>
          <li>ColdOutbox’s limits are safeguards. Your provider may set lower ones.</li>
          <li>Do not switch between mailboxes or domains to get around a limit or block.</li>
          <li>Your provider decides whether to restrict your mailbox. We do not control that.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'your-contacts',
    title: 'Your contacts',
    body: (
      <>
        <p>
          The contacts you import or create are yours. You decide why and how they are used, and we process them to run
          the service for you.
        </p>
        <p>
          Make sure you have the right to upload them, and answer their requests to see, correct or delete their data. A
          ColdOutbox address check is not permission to email someone.
        </p>
      </>
    ),
  },
  {
    id: 'unsubscribe',
    title: 'Unsubscribe and do-not-contact',
    body: (
      <>
        <p>Campaign messages, follow-ups and Compose emails include this line:</p>
        <p>
          <strong>{'If you would rather not hear from me again, reply "stop" and I will not write again.'}</strong>
        </p>
        <ul>
          <li>
            They also carry one-click unsubscribe headers. No unsubscribe link is added to the message body, and replies
            from the inbox and placement tests get neither.
          </li>
          <li>
            An opt-out applies to the workspace that sent the message, even if the lead is deleted or re-imported.
          </li>
          <li>Automatic detection of “stop” replies can miss some, especially outside English. Check your replies.</li>
          <li>
            Honour every opt-out, however it reaches you, and do not remove or work around the opt-out line, headers or
            do-not-contact list.
          </li>
          <li>Add any sender address or other wording your law requires.</li>
        </ul>
      </>
    ),
  },
  {
    id: 'ai-and-approval',
    title: 'AI and your approval',
    body: (
      <>
        <p>
          AI is optional. Built-in AI is not switched on. If you paste a prompt into your own AI tool, that provider’s
          terms apply.
        </p>
        <ul>
          <li>AI never approves or sends email.</li>
          <li>AI output can be wrong. Check it before you use it.</li>
          <li>
            Individual approval is the default. You may also approve a batch or a whole campaign plan. You are
            responsible for what you approve and send.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'third-party-services',
    title: 'Third-party services',
    body: (
      <p>
        ColdOutbox relies on services such as Google and Amazon Web Services, and can connect to others if those
        features are switched on. Their own terms apply, and we do not control them. ColdOutbox is not endorsed by or
        affiliated with Google or Microsoft.
      </p>
    ),
  },
  {
    id: 'your-content',
    title: 'Your content',
    body: (
      <p>
        You keep your rights in everything you add. You allow us to store and process it only to provide and protect the
        service, as described in the <Link to="/privacy">Privacy Policy</Link>.
      </p>
    ),
  },
  {
    id: 'open-source',
    title: 'Open source and self-hosting',
    body: (
      <>
        <p>
          The source code is available under the MIT licence, Copyright (c) 2026 Abhishek Kumar Tiwari. These Terms do
          not limit your rights under that licence. Third-party components keep their own licences.
        </p>
        <p>
          If you or someone else hosts a copy, these Terms do not apply to it. Whoever hosts it is responsible for it.
        </p>
        <p>
          <a href="https://github.com/Abhishek8229/ColdOutbox" rel="noopener noreferrer">
            Read the source code and licence
          </a>
        </p>
      </>
    ),
  },
  {
    id: 'availability',
    title: 'Availability',
    body: (
      <p>
        The service may change, pause or stop. We do not promise uptime, email delivery or data recovery, so keep your
        own copies of anything important. You can export your leads as a CSV file.
      </p>
    ),
  },
  {
    id: 'suspension',
    title: 'Suspension and leaving',
    body: (
      <>
        <p>
          We may pause a workspace or block access if it is being used to break these Terms, harm others or put the
          service at risk. If you think we got it wrong, email <ContactLink />.
        </p>
        <p>
          You can stop using ColdOutbox at any time. To have your account or data deleted, email <ContactLink />.
        </p>
      </>
    ),
  },
  {
    id: 'liability',
    title: 'Disclaimers and liability',
    body: (
      <p>
        ColdOutbox is provided “as is”, without warranties. To the extent the law allows, we are not liable for indirect
        losses, lost profit, lost data or a restricted mailbox or domain that results from using it. Nothing here
        removes rights that the law does not allow us to remove.
      </p>
    ),
  },
  {
    id: 'contact',
    title: 'Changes and contact',
    body: (
      <>
        <p>
          We may update these Terms and will change the date at the top. Material changes will be announced on the site
          first.
        </p>
        <p>
          Questions or abuse reports: <ContactLink />. If you received an unwanted email, you can also reply “stop” to
          its sender.
        </p>
      </>
    ),
  },
];

export function TermsPage() {
  return (
    <LegalLayout
      path="/terms"
      title="Terms of Service"
      summary={
        <p>
          Simple rules for using ColdOutbox. Contact people responsibly, follow your email provider’s rules and respect
          every opt-out.
        </p>
      }
      effective={EFFECTIVE_DATE}
      updated={UPDATED_DATE}
      sections={SECTIONS}
    />
  );
}
