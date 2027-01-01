import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { LegalLayout, type LegalSection } from './LegalLayout.tsx';
import { ContactLink, EFFECTIVE_DATE, OPERATOR_NAME, SITE, UPDATED_DATE } from './operator.tsx';

const GOOGLE_POLICY = 'https://developers.google.com/terms/api-services-user-data-policy';
const WORKSPACE_POLICY = 'https://developers.google.com/workspace/workspace-api-user-data-developer-policy';
const HETRIXTOOLS_PRIVACY = 'https://hetrixtools.com/privacy-policy/';
const SIMPLE_ANALYTICS_PRIVACY = 'https://www.simpleanalytics.com/privacy-policy';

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
    title: 'What the service does',
    body: (
      <>
        <p>
          This table shows what the hosted service does. An optional connection is used only after a workspace owner
          sets it up. Before we add a feature that uses more data, we will update this policy to describe it.
        </p>
        <Pairs
          head={['On the hosted service', 'Features']}
          rows={[
            [
              'Included',
              'Google sign-in, workspaces and team invitations, lead import and management, campaigns with follow-ups, writing messages by hand or with your own external AI tool, approvals, sending from your connected mailboxes (campaigns, manual emails, replies and placement tests), sending limits, opt-outs and do-not-contact, DNS checks on email domains, and reading a public company page you name.',
            ],
            [
              'Optional connections',
              'Google Workspace and Microsoft 365 mailboxes, blocklist checks with your own HetrixTools account, Google Postmaster Tools statistics, website attribution links, and website statistics from your own Simple Analytics account.',
            ],
            ['Not offered', 'Built-in AI writing or AI reply labels, payments and trial credits.'],
          ]}
        />
        <p>
          ColdOutbox sends email only from a mailbox you connected and allowed to send, and only after a person launches
          a campaign, confirms an email, sends a reply or starts a placement test.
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
    title: 'Google Workspace and Microsoft 365 mailboxes',
    body: (
      <>
        <p>
          Connecting a mailbox is optional and separate from sign-in. Only a workspace owner can do it, and Google or
          Microsoft asks for your consent first. Only work or school mailboxes can be connected: personal Gmail and
          personal Microsoft accounts are refused. Your provider or your organisation’s administrator may limit which
          accounts can connect.
        </p>
        <Pairs
          head={['Permission', 'What it is for']}
          rows={[
            [
              'Gmail: gmail.readonly',
              'Reading your address and send-as addresses, and reading mail to find replies, delivery failures, opt-outs and related conversations. This access continues while you are away.',
            ],
            [
              'Gmail: gmail.send',
              'Sending messages you approve. Asked for only if you choose Allow sending for a mailbox.',
            ],
            [
              'Microsoft Graph: User.Read',
              'Confirming which mailbox you connected, with its name, addresses and aliases.',
            ],
            [
              'Microsoft Graph: Mail.Read, offline_access',
              'The same reading features for Microsoft 365, including while you are away.',
            ],
            [
              'Microsoft: openid, profile',
              'Standard permissions that the Microsoft sign-in library adds. They do not sign you in to ColdOutbox.',
            ],
            [
              'Microsoft Graph: Mail.Send',
              'Sending messages you approve. Asked for only if you choose Allow sending for a mailbox.',
            ],
          ]}
        />
        <h3>Sending</h3>
        <ul>
          <li>
            A mailbox can send only after you choose Allow sending and grant the send permission. ColdOutbox sends
            messages you approved, or wrote and confirmed, from that mailbox. Scheduled campaign steps go out within
            your schedule and daily limits.
          </li>
          <li>
            Before each message it checks again for a stop, a reply, a bounce, an opt-out, approval and limits. A
            message whose outcome is unknown is held and not sent again automatically.
          </li>
          <li>
            For every message it sends it keeps a send record with the sending address, recipient address, subject,
            text, times and result.
          </li>
          <li>
            Campaign messages and Compose emails carry an opt-out line and a one-click unsubscribe header that leads to
            a ColdOutbox page. Using it adds the address to the workspace’s do-not-contact list.
          </li>
        </ul>
        <h3>What is read and stored</h3>
        <ul>
          <li>
            ColdOutbox reads the headers of messages in the synced period, normally the last 90 days and then new mail.
            It checks connected mailboxes automatically, about every five minutes. For Gmail this includes Spam and
            Trash. For Microsoft 365 it includes Junk, Deleted Items, Archive and your own folders, but not Drafts or
            Outbox. To recognise a reply, it may request more headers of an individual message.
          </li>
          <li>
            It stores messages that relate to your outreach: conversations with leads you contacted, replies to messages
            sent through ColdOutbox, and possible matches that it holds for you to confirm. For a possible match it
            keeps only the sender, subject and date until you confirm it.
          </li>
          <li>
            For stored messages it keeps the sender, recipients, subject, dates, message identifiers and the plain text
            of the body. It does not store attachments.
          </li>
          <li>
            The text of a delivery failure report is read to find the address and reason, even when it is about mail you
            sent elsewhere; such a report is not stored as a message. A permanent failure can add that address to your
            do-not-contact list, and so can a reply that asks you to stop.
          </li>
          <li>It checks the SPF, DKIM, DMARC and MX records of the domain of a connected mailbox.</li>
          <li>ColdOutbox does not label, move, delete or mark messages in your mailbox.</li>
        </ul>
        <h3>How mailbox data is protected</h3>
        <p>
          Mailbox access tokens and the bodies of synced messages are encrypted with AES-256-GCM. The encryption key is
          kept in the server’s configuration, not in the database. Addresses, names and subject lines, and the text of
          messages you write or send with ColdOutbox, are not separately encrypted in the database. In a workspace,
          synced conversations are shown only to the owners and operators who were given access to that mailbox.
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
            sent, delivery-failure, opt-out and auto-reply records (with the mailbox address, the recipient domain and a
            hash of the recipient address), activity history, do-not-contact entries and backups remain.
          </li>
          <li>
            If your provider refuses or revokes the access, ColdOutbox deletes the stored token and asks you to
            reconnect.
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
          that mailbox. On the hosted service, nothing from your Google data is sent to any AI provider. If a workspace
          owner connects HetrixTools, it receives the domain name of each connected mailbox, which for a Google mailbox
          comes from your Google data. We would update this policy and ask for your consent before any new use of Google
          data.
        </p>
      </>
    ),
  },
  {
    id: 'postmaster',
    title: 'Google Postmaster Tools',
    body: (
      <>
        <p>
          This is optional and read-only. A workspace owner gives a separate Google consent, apart from sign-in and from
          any mailbox. It is available once we have set up its Google connection; until then the Deliverability page
          says it is not set up.
        </p>
        <ul>
          <li>
            The permissions are openid, email and postmaster.traffic.readonly. They let ColdOutbox confirm which Google
            account you used and read Postmaster Tools statistics. They give no access to mail.
          </li>
          <li>
            ColdOutbox asks Google for statistics about the domains of your sending mailboxes, such as spam rate and
            authentication results. It changes nothing in Postmaster Tools.
          </li>
          <li>
            It stores the Google account’s email address, a hash of its account identifier, an encrypted refresh token
            and the daily statistics by domain. The first read covers up to 120 days.
          </li>
          <li>
            While a mailbox is connected, you can disconnect on the Deliverability page. This deletes the token and the
            statistics and asks Google to revoke the access. Otherwise, email us.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'company-research',
    title: 'Company research',
    body: (
      <>
        <p>
          When you turn research on for a campaign and enter the address of a public page, our server requests that
          page. The website sees the request come from our server, identified as ColdOutbox company research. ColdOutbox
          sends it no lead details. It keeps the page address, its title and a few sentences from it, with the date
          read. No AI is involved, and it does not look up people or contact details.
        </p>
      </>
    ),
  },
  {
    id: 'blocklist',
    title: 'Blocklist checks with HetrixTools',
    body: (
      <>
        <p>
          This is optional and unused until a workspace owner saves the API key of the workspace’s own{' '}
          <External href={HETRIXTOOLS_PRIVACY}>HetrixTools</External> account.
        </p>
        <ul>
          <li>
            ColdOutbox sends HetrixTools the domain names of your connected mailboxes with your key, and reads the
            results of the blacklist monitors you created there. It sends no lead details, email addresses or message
            content, and it never creates, changes or deletes a monitor.
          </li>
          <li>
            It stores whether each domain is listed, the names of the lists and when HetrixTools last checked. A listing
            puts a hold on the domain.
          </li>
          <li>
            Checks are not continuous. ColdOutbox reads results when you save the key, when someone presses Read
            blocklist results, or when someone opens the Deliverability page and a domain has no result yet or it is
            more than a day old.
          </li>
          <li>
            Removing the key deletes it from ColdOutbox. Results already read and any holds stay in the workspace. The
            button is on the Deliverability page while a mailbox is connected. You can always revoke the key in
            HetrixTools.
          </li>
        </ul>
      </>
    ),
  },
  {
    id: 'website-statistics',
    title: 'Website attribution and Simple Analytics',
    body: (
      <>
        <p>
          These features are about your own website. This ColdOutbox site runs no website analytics script. Both are
          optional and off until a workspace owner turns them on.
        </p>
        <h3>Attribution links</h3>
        <p>
          A mailbox can have one direct link to your website that ends in a fixed reference code naming that mailbox,
          for example <code>?ref=m1</code>. Everyone who receives the link of that mailbox gets the same code. It does
          not identify a recipient, and the link goes straight to your website without a redirect. The link is added
          only where you turn attribution on.
        </p>
        <h3>Simple Analytics statistics</h3>
        <ul>
          <li>
            A workspace owner saves the website name, the API key of the workspace’s own{' '}
            <External href={SIMPLE_ANALYTICS_PRIVACY}>Simple Analytics</External> account and, optionally, event names.
          </li>
          <li>
            ColdOutbox sends Simple Analytics that key, the website name, a date range, your mailbox codes and event
            names. It sends nothing about your leads or your mail.
          </li>
          <li>
            It reads daily pageview and visitor totals for the last 180 days and event totals, and stores those totals.
            It does not request or store information about individual visitors.
          </li>
          <li>Figures are read when you connect and when someone refreshes them.</li>
          <li>Disconnecting deletes the key and the stored totals.</li>
        </ul>
        <p>
          The analytics script on your website is yours. You are responsible for telling your visitors what it collects.
        </p>
      </>
    ),
  },
  {
    id: 'no-tracking',
    title: 'No email tracking',
    body: (
      <>
        <p>
          ColdOutbox does not track email opens or individual clicks. It adds no tracking pixel, click redirect,
          shortened link or recipient identifier to a link. A website attribution code identifies the sending mailbox,
          never the recipient, and website statistics are totals.
        </p>
        <p>
          A message carries a standard message identifier and, for campaign and Compose emails, a random unsubscribe
          token used only to stop further messages. ColdOutbox stores a hash of that token.
        </p>
      </>
    ),
  },
  {
    id: 'ai',
    title: 'AI features and third-party AI',
    body: (
      <>
        <h3>Your own AI tool</h3>
        <p>
          ColdOutbox can prepare a prompt that you copy into an AI tool you choose, and you import the answer yourself.
          ColdOutbox sends nothing to that tool. What you paste there is handled under that provider’s terms, so check
          the prompt before you share it.
        </p>
        <h3>Built-in AI</h3>
        <p>
          The hosted service offers no built-in AI, so ColdOutbox sends none of your data to an AI provider. If that
          changes, we will update this policy first.
        </p>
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
              'Protect a mailbox or Postmaster Tools connection while you give consent. Last 10 minutes.',
            ],
            [
              'Browser storage',
              'Remembers your theme, sidebar and table columns. It holds no password or session token.',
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
            [
              'Google',
              'Sign-in; reading and sending mail if you connect a Google Workspace mailbox; statistics if you connect Postmaster Tools.',
            ],
            ['Microsoft', 'Reading and sending mail if you connect a Microsoft 365 mailbox.'],
            ['People you email, and their providers', 'Receive the messages you send from your mailbox.'],
            [
              'HetrixTools (your account)',
              'Only if a workspace owner saves a key: receives the domain names of connected mailboxes.',
            ],
            [
              'Simple Analytics (your account)',
              'Only if a workspace owner saves a key: receives your website name, date ranges, mailbox codes and event names.',
            ],
            ['Company websites you name', 'Receive a request from our server for the page you entered.'],
          ]}
        />
        <p>
          A HetrixTools or Simple Analytics account is yours. That provider’s terms and privacy policy apply to what it
          receives and keeps.
        </p>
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
          <li>
            Mailbox and Postmaster Tools tokens, synced message bodies and saved provider API keys are also encrypted in
            the database.
          </li>
          <li>
            HetrixTools and Simple Analytics keys belong to the workspace that added them. ColdOutbox uses them only for
            that workspace and does not show them again.
          </li>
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
              'Send records (with recipient, subject and text), approvals and activity history',
              'For as long as the workspace exists, so that what was done can be checked.',
            ],
            [
              'Do-not-contact entries',
              'Kept after a lead is deleted, so that the person is not contacted again. They are stored as a one-way hash of the address together with limited details.',
            ],
            ['Temporary import rows', '24 hours after the import finishes or an unconfirmed upload.'],
            [
              'Delivery-failure, opt-out and auto-reply records',
              'With the workspace, even after the mailbox is removed.',
            ],
            ['Synced mail', 'Until the mailbox is removed or you ask us to delete it.'],
            [
              'Mailbox access tokens',
              'Until you disconnect or remove the mailbox, or your provider refuses the access.',
            ],
            [
              'Postmaster Tools token',
              'Until you disconnect, connect another Google account or the access stops working.',
            ],
            ['Postmaster Tools statistics', 'Until you disconnect or connect another Google account.'],
            ['Company research results', 'With the workspace, until you ask us to delete them.'],
            ['HetrixTools and Simple Analytics keys', 'Until you remove or disconnect them.'],
            ['Blocklist results', 'With the workspace, until you ask us to delete them.'],
            ['Website statistics', 'Replaced at each refresh and deleted when you disconnect Simple Analytics.'],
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
          may keep the minimum needed to honour opt-outs, meet legal duties or deal with abuse and disputes. Your name
          can remain in a workspace’s activity history until that workspace is deleted. Deleted data leaves nightly
          backups and daily snapshots as they expire. A snapshot taken before maintenance can hold it until we delete
          that snapshot. If we restore a backup, we repeat your deletion by hand.
        </p>
        <p>
          You can disconnect integrations yourself: disconnect or remove a mailbox under Mailboxes, and disconnect
          Simple Analytics in workspace Settings. While a mailbox is connected, you can also disconnect Postmaster Tools
          and remove a HetrixTools key on the Deliverability page. Otherwise, email us.
        </p>
        <p>
          You can also remove ColdOutbox’s access at{' '}
          <External href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</External> for
          Google, or <External href="https://myapps.microsoft.com">myapps.microsoft.com</External> for Microsoft. This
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
          People who use ColdOutbox choose whom to contact and are responsible for having your permission and a lawful
          reason to do so. Your details may be stored in their workspace.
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
          access to your email. Connecting a mailbox is a separate, optional step that does.
        </p>
      }
      effective={EFFECTIVE_DATE}
      updated={UPDATED_DATE}
      sections={SECTIONS}
    />
  );
}
