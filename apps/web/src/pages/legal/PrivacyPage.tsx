import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { LegalLayout, type LegalSection } from './LegalLayout.tsx';
import { ContactLink, EFFECTIVE_DATE, OPERATOR_NAME, SITE, UPDATED_DATE } from './operator.tsx';

const GOOGLE_POLICY = 'https://developers.google.com/terms/api-services-user-data-policy';
const WORKSPACE_POLICY = 'https://developers.google.com/workspace/workspace-api-user-data-developer-policy';

function External({ href, children }: { href: string; children: ReactNode }) {
  return (
    <a href={href} rel="noopener noreferrer">
      {children}
    </a>
  );
}

/** A two-column table: the first column names the row. */
function Pairs({ head, rows }: { head: [string, string]; rows: [string, ReactNode][] }) {
  return (
    <table>
      <thead>
        <tr>
          <th scope="col">{head[0]}</th>
          <th scope="col">{head[1]}</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(([name, value]) => (
          <tr key={name}>
            <th scope="row">{name}</th>
            <td>{value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const SECTIONS: LegalSection[] = [
  {
    id: 'who-we-are',
    title: 'Who this policy covers',
    body: (
      <>
        <p>
          ColdOutbox is an email outreach workspace. The hosted service at <a href={SITE}>{SITE}</a> is run by{' '}
          {OPERATOR_NAME}, an individual developer (“we”, “us”). You can reach us at <ContactLink />.
        </p>
        <p>
          This policy covers the hosted service only. ColdOutbox is also open-source software. If you use a copy that
          someone else runs, that person or organisation handles your data and their policy applies.
        </p>
        <p>
          We decide how your account data is handled. For the contacts, campaigns and messages you put into a workspace,
          you decide why and how they are used, and we process them to provide the service to you.
        </p>
      </>
    ),
  },
  {
    id: 'enabled-features',
    title: 'What is switched on today',
    body: (
      <>
        <p>
          Some features of the software are not enabled on the hosted service. This policy also describes mailboxes and
          AI drafting, marked as not enabled. Before we switch on any other feature, we will update this policy to
          describe the data it uses.
        </p>
        <Pairs
          head={['Status on the hosted service', 'Features']}
          rows={[
            [
              'Enabled',
              'Google sign-in, workspaces and team invitations, lead import and management, campaign setup, writing messages by hand or with your own external AI tool, approving them, simulating a campaign with assumed mailbox capacity, and DNS checks on email domains.',
            ],
            [
              'Not enabled',
              'Connecting Gmail, Google Workspace or Microsoft 365 mailboxes, sending or reading real email, built-in AI drafting, company website research, Google Postmaster Tools, blocklist monitoring, website analytics, payments and trial credits.',
            ],
          ]}
        />
        <p>
          Because mailboxes are not enabled, the hosted service does not currently request access to anyone’s Gmail or
          Microsoft mail. A simulation uses figures you choose in place of real mailboxes. It contacts no one and sends
          nothing to an email provider.
        </p>
      </>
    ),
  },
  {
    id: 'google-sign-in',
    title: 'Signing in with Google',
    body: (
      <>
        <p>
          Google sign-in is the only way to create an account. Google sends us a signed token that confirms who you are.
          From it we use and store:
        </p>
        <ul>
          <li>your Google account identifier, so we recognise you at the next sign-in;</li>
          <li>your verified email address;</li>
          <li>your name (the first name is also used to name your first workspace);</li>
          <li>when the account was created and when you last signed in.</li>
        </ul>
        <p>
          We use this to create and secure your account, to show your name and email address to the members of your
          workspaces, and to match invitations to the right person. Your name is also recorded in workspace activity
          history.
        </p>
        <p>
          Signing in gives ColdOutbox no access to your Gmail, Drive, contacts or calendar. We do not receive your
          password, and we do not store your profile picture.
        </p>
        <p>
          The sign-in page loads Google’s sign-in script. Google receives your IP address and browser details and may
          use its own cookies, under the{' '}
          <External href="https://policies.google.com/privacy">Google Privacy Policy</External>.
        </p>
      </>
    ),
  },
  {
    id: 'your-content',
    title: 'Contacts, leads and campaigns you add',
    body: (
      <>
        <p>
          You and your team choose what goes into a workspace. Depending on your files and settings, it can include:
        </p>
        <ul>
          <li>
            contact details such as email address, name, job title, company, website, LinkedIn address, phone number and
            location;
          </li>
          <li>
            notes, tags, stages, lists, earlier outreach history, permission records and any other column you keep;
          </li>
          <li>campaigns, message drafts, subjects, approvals, schedules and results;</li>
          <li>do-not-contact entries, team members, roles, invitations and workspace activity history.</li>
        </ul>
        <p>
          When you import a CSV or Excel file, ColdOutbox reads its contents and does not keep the original file.
          Temporary import rows are deleted 24 hours after the import finishes, or 24 hours after an upload you never
          confirm. The values you chose to import stay on the lead.
        </p>
        <p>
          We use this content only to run the features you use. ColdOutbox does not scrape websites for contacts, and it
          does not sell, share or pool your leads with other workspaces. It checks the email domains in your lists with
          DNS lookups, which involve the domain name and not the full address.
        </p>
        <p>
          Invitations are links that you copy and send yourself. ColdOutbox stores the invited email address and sends
          no email of its own.
        </p>
      </>
    ),
  },
  {
    id: 'mailboxes',
    title: 'Gmail and Microsoft 365 mailboxes (not enabled)',
    body: (
      <>
        <p>
          <strong>Mailbox connection is currently switched off on the hosted service.</strong> When it is available, it
          is a separate step from sign-in, only a workspace owner can do it, and Google or Microsoft asks for your
          consent first. Personal Gmail and personal Microsoft accounts cannot be connected.
        </p>
        <Pairs
          head={['Permission', 'What it is for']}
          rows={[
            [
              'Gmail: gmail.readonly',
              'Reading your address and send-as names, and finding replies, bounces and related conversations.',
            ],
            ['Gmail: gmail.send', 'Sending the messages you approve. Asked for only if you allow sending.'],
            [
              'Microsoft: User.Read, Mail.Read, offline_access',
              'The same reading features for Microsoft 365, including while you are away.',
            ],
            ['Microsoft: Mail.Send', 'Sending the messages you approve. Asked for only if you allow sending.'],
          ]}
        />
        <h3>What would be read and stored</h3>
        <ul>
          <li>
            ColdOutbox reads the headers of messages in the synced period, normally the last 90 days and then new mail.
            For Gmail this includes Spam and Trash.
          </li>
          <li>
            It stores messages that relate to your outreach: conversations with leads you contacted, replies to messages
            sent through ColdOutbox, and possible matches that it holds for you to confirm.
          </li>
          <li>
            For stored messages it keeps the sender, recipients, subject, dates, message identifiers and the plain text
            of the body. It does not store attachments.
          </li>
          <li>
            Delivery failure reports are processed even when they are about mail you sent elsewhere. A permanent failure
            can add that address to your do-not-contact list.
          </li>
        </ul>
        <p>
          Access tokens and the bodies of synced messages are encrypted with AES-256-GCM. Addresses, names and subject
          lines, and the text of messages you write or send in ColdOutbox, are not separately encrypted in the database.
        </p>
        <h3>Disconnecting and removing</h3>
        <ul>
          <li>
            <strong>Disconnect</strong> deletes our stored token and, for Google, asks Google to revoke it.
            Conversations already stored are kept. For Microsoft, also remove the app at{' '}
            <External href="https://myapps.microsoft.com">myapps.microsoft.com</External>.
          </li>
          <li>
            <strong>Remove</strong> also deletes the mailbox’s stored conversations and messages. Records of what was
            sent, activity history, do-not-contact entries and backups remain.
          </li>
          <li>
            Deleting a message in Gmail or Outlook does not delete the copy already stored in ColdOutbox. Remove the
            mailbox, or ask us, to delete it.
          </li>
        </ul>
        <p>
          If ColdOutbox refuses a mailbox after you consented, for example a personal account, it discards the token.
          You can remove the access from your Google or Microsoft account settings.
        </p>
      </>
    ),
  },
  {
    id: 'google-user-data',
    title: 'Google user data and Limited Use',
    body: (
      <>
        <p>
          ColdOutbox’s use and transfer to any other app of information received from Google APIs will adhere to the{' '}
          <External href={GOOGLE_POLICY}>Google API Services User Data Policy</External>, including the Limited Use
          requirements. This includes information from Google Workspace APIs, under the{' '}
          <External href={WORKSPACE_POLICY}>Google Workspace API user data and developer policy</External>.
        </p>
        <p>For data from Google APIs:</p>
        <ul>
          <li>we use it only to provide or improve the features you can see in ColdOutbox;</li>
          <li>
            we transfer it only as needed to provide those features with your consent, for security, to comply with the
            law, or as part of a merger or sale of the service after your explicit prior consent;
          </li>
          <li>we never sell it, use it for advertising, give it to data brokers or use it to assess credit;</li>
          <li>
            we do not use it to develop, improve or train generalised or non-personalised AI or machine-learning models;
          </li>
          <li>
            no person reads your Gmail or Postmaster Tools data unless you give explicit permission for specific
            messages, it is needed for security (for example to investigate abuse or a fault), the law requires it, or
            it has been aggregated and anonymised for internal operations.
          </li>
        </ul>
        <p>
          Your sign-in name and email address are shown to members of your workspaces, and we use them to run and
          support your account. Members of your workspace can read synced conversations only if they are given access to
          that mailbox. On the hosted service, content from connected mailboxes is not sent to any AI provider. We would
          update this policy and ask for your consent before any new use of Google data.
        </p>
      </>
    ),
  },
  {
    id: 'ai',
    title: 'AI features and third-party AI',
    body: (
      <>
        <h3>Your own AI tool (enabled)</h3>
        <p>
          ColdOutbox can prepare a prompt that you copy into an AI tool you choose, and you import the answer yourself.
          ColdOutbox sends nothing to that tool. What you paste there is handled under that provider’s terms, so check
          the prompt before you share it.
        </p>
        <h3>Built-in AI drafting with Wiro (not enabled)</h3>
        <p>
          If built-in AI were enabled, ColdOutbox would send a drafting request to Wiro (api.wiro.ai) only when you ask
          for it. The request can contain the lead fields you allow (by default name, job title, company, company
          domain, website and industry), your campaign purpose and background text, message structure, approved company
          facts, writing samples, an earlier draft and your sender name, which can come from a connected mailbox.
          ColdOutbox filters out email addresses and phone numbers by pattern, which may not catch every personal
          detail.
        </p>
        <p>
          The software can also be configured to label replies with AI. Sending mailbox content to an outside AI
          provider is off unless the operator turns it on, and it is off on the hosted service.
        </p>
        <p>AI never approves or sends a message.</p>
      </>
    ),
  },
  {
    id: 'cookies-and-logs',
    title: 'Cookies, browser storage and logs',
    body: (
      <>
        <p>ColdOutbox uses no advertising or analytics cookies, tracking pixels or open and click tracking.</p>
        <Pairs
          head={['Item', 'Purpose and lifetime']}
          rows={[
            [
              'Session cookie (__Host-co_session)',
              'Keeps you signed in. Ends after 12 hours without activity, and after 7 days at the latest.',
            ],
            ['Sign-in cookie (__Host-co_login_…)', 'Protects one sign-in attempt. Lasts 10 minutes.'],
            [
              'Connection cookies',
              'Protect a mailbox or Postmaster Tools connection, when those are enabled. Last 10 minutes.',
            ],
            [
              'Browser storage',
              'Remembers your theme, sidebar, table columns and simulation figures, and the identifier of a running AI task. It holds no password or session token.',
            ],
          ]}
        />
        <p>
          The server logs each request: the time, method, address requested, host, your IP address and port. The address
          requested can include text you searched for, including an email address, or a file name. Cookies, access
          tokens and secrets are removed from application logs.
        </p>
        <p>
          Application logs are limited by size, about 50 MB for each part of the service, and older entries are
          overwritten. Web server error logs are not filtered this way. They can contain IP addresses and requested
          addresses, including search text. They are copied to Amazon’s logging service for 14 days, and a limited
          number of rotated files stay on the server. IP addresses are also used, in memory, to limit repeated requests
          and account creation.
        </p>
      </>
    ),
  },
  {
    id: 'use',
    title: 'Why we use your information',
    body: (
      <>
        <ul>
          <li>To provide the service you ask for, including sign-in, workspaces and the features you use.</li>
          <li>To keep the service secure, prevent spam and abuse, and fix faults.</li>
          <li>To answer your questions and privacy requests.</li>
          <li>To meet legal obligations.</li>
        </ul>
        <p>
          Where the law asks for a legal basis, we rely on the contract with you, our legitimate interest in a secure
          and lawful service, legal obligations, and your consent where you give it, such as when connecting a mailbox.
        </p>
        <p>We do not sell personal information, show advertising or use your data to build profiles for others.</p>
      </>
    ),
  },
  {
    id: 'sharing',
    title: 'Who we share data with',
    body: (
      <>
        <p>
          Members of your workspace see its data according to their role. Outside your workspace, data goes only to the
          providers needed to run the service, to the services you choose to connect, or where the law requires it.
        </p>
        <Pairs
          head={['Provider', 'Role']}
          rows={[
            [
              'Amazon Web Services',
              'Hosting, database disk, encrypted backups, DNS resolution and delivery of the site through Amazon CloudFront.',
            ],
            ['Google', 'Sign-in. Gmail and Postmaster Tools only if enabled and connected by you.'],
            [
              'Optional, not enabled',
              'Microsoft (mailboxes), Wiro (AI drafting), HetrixTools (sending-domain blocklist checks), Simple Analytics (your website’s visit totals), company websites you choose to research, and Razorpay (payments).',
            ],
          ]}
        />
        <p>
          If the service is transferred to another operator, we will tell you first, and Google user data will move only
          with your explicit consent.
        </p>
      </>
    ),
  },
  {
    id: 'storage-and-security',
    title: 'Storage, location and security',
    body: (
      <>
        <p>
          The hosted service stores its data on Amazon Web Services in Sydney, Australia. Amazon CloudFront delivers the
          site through locations around the world. If you are outside Australia, your information is transferred to and
          processed in Australia and may pass through other countries.
        </p>
        <ul>
          <li>Connections to the site are encrypted with HTTPS.</li>
          <li>The server disk and its snapshots are encrypted.</li>
          <li>Database backups are encrypted, and the key needed to open them is not kept on the server.</li>
          <li>Mailbox tokens, synced message bodies and saved provider API keys are also encrypted in the database.</li>
          <li>Database rules keep each workspace separate, and roles limit what members can do.</li>
          <li>Session cookies cannot be read by page scripts.</li>
        </ul>
        <p>
          The operator has administrative access to the server and database and uses it only to run, secure and support
          the service and to meet legal obligations. No system is completely secure. If a breach affects your data, we
          will tell you and the relevant authorities where the law or Google’s policies require it.
        </p>
      </>
    ),
  },
  {
    id: 'retention',
    title: 'How long we keep data',
    body: (
      <>
        <Pairs
          head={['Data', 'Kept']}
          rows={[
            ['Account details', 'Until you ask us to delete the account.'],
            [
              'Leads and campaigns',
              'Until deletion is requested. Deleting in the app moves them to a recycle bin or hides them; it does not erase them.',
            ],
            [
              'Send records, approvals and activity history',
              'For as long as the workspace exists, so that what was done can be checked.',
            ],
            [
              'Do-not-contact entries',
              'Kept after a lead is deleted, so that the person is not contacted again. They are stored as a one-way hash of the address together with limited details.',
            ],
            ['Temporary import rows', '24 hours after the import finishes or an unconfirmed upload.'],
            ['Synced mail, when enabled', 'Until the mailbox is removed or you ask us to delete it.'],
            [
              'Backups',
              'Made each night. Off-server copies are deleted after 30 days. Older server copies are cleared after about 14 days, keeping the most recent ones. Small encrypted recovery records of opt-outs and access decisions are made with them; the 14-day server cleanup does not remove these.',
            ],
            [
              'Disk snapshots',
              'Daily snapshots are kept for 7 days. A snapshot taken before maintenance is kept until we delete it.',
            ],
            ['Logs', 'As described under cookies, browser storage and logs.'],
          ]}
        />
      </>
    ),
  },
  {
    id: 'deletion',
    title: 'Deleting your data and revoking access',
    body: (
      <>
        <p>
          There is no button yet to delete a whole account or workspace. Email <ContactLink /> from the address you sign
          in with and say what you want deleted. We will confirm the request is yours and complete it within 30 days. We
          may keep the minimum needed to honour opt-outs, meet legal duties or deal with abuse and disputes. Deleted
          data leaves nightly backups and daily snapshots as they expire. A snapshot taken before maintenance can hold
          it until we delete that snapshot. If we restore a backup, we repeat your deletion.
        </p>
        <p>
          You can remove ColdOutbox’s access to your Google account at any time at{' '}
          <External href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</External>. This
          stops future access. It does not delete data ColdOutbox already holds, so ask us as well if you want that
          deleted.
        </p>
        <p>You can export your leads as a CSV file in the app. Ask us for a copy of other data about you.</p>
      </>
    ),
  },
  {
    id: 'your-rights',
    title: 'Your rights and privacy requests',
    body: (
      <>
        <p>
          Depending on where you live, you may have the right to access, correct, delete or receive a copy of your
          personal data, to object to or restrict its use, and to withdraw consent. Email <ContactLink />. We answer
          within 30 days, or sooner where the law requires. We will not treat you worse for using these rights.
        </p>
        <p>
          If you are unhappy with our answer, you can complain to the data protection or privacy authority where you
          live.
        </p>
      </>
    ),
  },
  {
    id: 'email-recipients',
    title: 'If a ColdOutbox user contacted you',
    body: (
      <>
        <p>
          People who use ColdOutbox choose whom to contact and are responsible for having a lawful reason to do so. Your
          details may be stored in their workspace.
        </p>
        <p>
          Reply “stop” to their message, or use your mail app’s unsubscribe button if it shows one. You can also email{' '}
          <ContactLink /> to object, ask what is held about you or ask for deletion, or report abuse. Include the
          address that was contacted and a copy of the message if you have it.
        </p>
      </>
    ),
  },
  {
    id: 'children',
    title: 'Children',
    body: (
      <p>ColdOutbox is an outreach tool and is not directed at children. We do not knowingly collect their data.</p>
    ),
  },
  {
    id: 'changes',
    title: 'Changes and contact',
    body: (
      <>
        <p>
          When this policy changes we update the date at the top. We announce material changes on the site before they
          take effect, and ask for consent first where the law or Google’s policies require it.
        </p>
        <p>
          Questions and requests: {OPERATOR_NAME}, <ContactLink />. See also the{' '}
          <Link to="/terms">Terms of Service</Link>.
        </p>
      </>
    ),
  },
];

export function PrivacyPage() {
  return (
    <LegalLayout
      path="/privacy"
      title="Privacy Policy"
      summary={
        <p>
          What the hosted ColdOutbox service collects, why, who receives it, how long it is kept and how to have it
          deleted. Signing in with Google gives ColdOutbox your name, email address and account identifier. It gives no
          access to your email.
        </p>
      }
      effective={EFFECTIVE_DATE}
      updated={UPDATED_DATE}
      sections={SECTIONS}
    />
  );
}
