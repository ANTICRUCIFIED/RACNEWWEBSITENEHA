export type MailPortal = 'contact' | 'careers';

export interface MailBridgePayload {
  to_email: string;
  to_name: string;
  subject: string;
  html_body: string;
  portal: MailPortal;
}

export interface ContactSubmissionInput {
  firstName: string;
  lastName: string;
  email: string;
  phoneNumber: string;
  subject: string;
  message: string;
  isBdmApplication: boolean;
  portal: MailPortal;
}

export class MailBridgeError extends Error {
  public readonly statusCode: number;
  public readonly details: string;
  public readonly endpoint?: string;

  constructor(message: string, statusCode = 502, details?: string, endpoint?: string) {
    super(message);
    this.name = 'MailBridgeError';
    this.statusCode = statusCode;
    this.details = details || message;
    this.endpoint = endpoint;
  }
}

const isNonEmptyEnv = (val: string | undefined): val is string =>
  typeof val === 'string' && val.trim() !== '' && val !== 'undefined' && val !== 'null';

const stripWrappingQuotes = (val: string): string =>
  val.trim().replace(/^(['"])(.*)\1$/, '$2').trim();

export const escapeHtml = (val: unknown): string =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const sanitizeHeaderValue = (val: string): string =>
  val.replace(/[\r\n]+/g, ' ').trim();

const sanitizeTelHref = (phone: string): string =>
  phone.replace(/[^+\d\s()-]/g, '').trim();

const TARGET_DISPATCH_PATH = '/api/mail/bridge/admin-dispatch';

const buildBridgeEndpoint = (parsedUrl: URL): string => {
  const cleanPath = parsedUrl.pathname.replace(/\/+$/, '');
  const lowerPath = cleanPath.toLowerCase();

  let finalPath: string;
  if (lowerPath.endsWith(TARGET_DISPATCH_PATH) || lowerPath.endsWith('/admin-dispatch')) {
    finalPath = cleanPath;
  } else if (lowerPath.endsWith('/api/mail/bridge')) {
    finalPath = `${cleanPath}/admin-dispatch`;
  } else if (lowerPath.endsWith('/api/mail')) {
    finalPath = `${cleanPath}/bridge/admin-dispatch`;
  } else if (lowerPath.endsWith('/api')) {
    finalPath = `${cleanPath}/mail/bridge/admin-dispatch`;
  } else {
    finalPath = `${cleanPath}${TARGET_DISPATCH_PATH}`;
  }

  return `${parsedUrl.origin}${finalPath}`;
};

const resolveBridgeEndpoint = (): {
  endpoint: string;
  originFallbackEndpoint: string | null;
  relaySecret: string;
} => {
  const rawUrl = process.env.MAIL_BRIDGE_URL;
  const rawSecret = process.env.MAIL_RELAY_SECRET;

  if (!isNonEmptyEnv(rawUrl) || !isNonEmptyEnv(rawSecret)) {
    throw new MailBridgeError(
      'Email dispatch service is not configured on the server.',
      503,
      'Missing MAIL_BRIDGE_URL or MAIL_RELAY_SECRET environment configuration.'
    );
  }

  const normalizedUrl = stripWrappingQuotes(rawUrl);
  const normalizedSecret = stripWrappingQuotes(rawSecret);

  if (!normalizedUrl || !normalizedSecret) {
    throw new MailBridgeError(
      'Email dispatch service is not configured on the server.',
      503,
      'MAIL_BRIDGE_URL or MAIL_RELAY_SECRET is empty.'
    );
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(normalizedUrl);
  } catch {
    throw new MailBridgeError(
      'Email dispatch service URL is invalid.',
      500,
      'MAIL_BRIDGE_URL must be a valid HTTPS URL.'
    );
  }

  if (parsedUrl.protocol !== 'https:') {
    throw new MailBridgeError(
      'Email dispatch service must use HTTPS.',
      500,
      'MAIL_BRIDGE_URL must use the https:// protocol.'
    );
  }

  const primaryEndpoint = buildBridgeEndpoint(parsedUrl);
  const rootEndpoint = `${parsedUrl.origin}${TARGET_DISPATCH_PATH}`;

  return {
    endpoint: primaryEndpoint,
    originFallbackEndpoint: primaryEndpoint !== rootEndpoint ? rootEndpoint : null,
    relaySecret: normalizedSecret,
  };
};

async function postToBridgeEndpoint(
  endpoint: string,
  relaySecret: string,
  sanitizedPayload: MailBridgePayload
): Promise<{ response: Response; rawText: string; parsedBody: any }> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 22000);

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'X-Relay-Secret': relaySecret,
      },
      body: JSON.stringify(sanitizedPayload),
      signal: controller.signal,
    });
  } catch (networkErr: any) {
    const reason =
      networkErr?.name === 'AbortError'
        ? 'Mail bridge submission outcome uncertain after 22 seconds; check the mail queue before retrying.'
        : networkErr?.message || String(networkErr);
    throw new MailBridgeError(
      'Unable to reach the email dispatch service.',
      502,
      reason,
      endpoint
    );
  } finally {
    clearTimeout(timeout);
  }

  const rawText = await response.text();
  let parsedBody: any = null;
  if (rawText) {
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      parsedBody = null;
    }
  }

  return { response, rawText, parsedBody };
}

export async function dispatchViaMailBridge(payload: MailBridgePayload): Promise<unknown> {
  const { endpoint, originFallbackEndpoint, relaySecret } = resolveBridgeEndpoint();

  const sanitizedPayload: MailBridgePayload = {
    to_email: sanitizeHeaderValue(payload.to_email),
    to_name: sanitizeHeaderValue(payload.to_name).slice(0, 120),
    subject: sanitizeHeaderValue(payload.subject).slice(0, 200),
    html_body: payload.html_body,
    portal: payload.portal,
  };

  if (!sanitizedPayload.subject || !sanitizedPayload.html_body || sanitizedPayload.html_body.length > 100000 ||
      sanitizedPayload.to_email.length > 254) {
    throw new MailBridgeError('Invalid mail dispatch payload.', 400, 'Notification exceeds the Mailbridge field limits.');
  }

  let activeEndpoint = endpoint;
  let attempt = await postToBridgeEndpoint(activeEndpoint, relaySecret, sanitizedPayload);

  if (attempt.response.status === 404 && originFallbackEndpoint) {
    activeEndpoint = originFallbackEndpoint;
    attempt = await postToBridgeEndpoint(activeEndpoint, relaySecret, sanitizedPayload);
  }

  const { response, rawText, parsedBody } = attempt;

  if (!response.ok) {
    let detailFromBody: unknown =
      parsedBody?.detail || parsedBody?.error || parsedBody?.message;

    if (!detailFromBody) {
      if (rawText && /<html|<!doctype|<title|<body/i.test(rawText)) {
        const titleMatch = rawText.match(/<title[^>]*>([^<]+)<\/title>/i);
        const h1Match = rawText.match(/<h1[^>]*>([^<]+)<\/h1>/i);
        detailFromBody =
          (titleMatch?.[1] || h1Match?.[1] || response.statusText || `HTTP ${response.status}`).trim();
      } else if (rawText) {
        detailFromBody = rawText.replace(/\s+/g, ' ').trim().slice(0, 300);
      } else {
        detailFromBody = response.statusText || 'Unknown upstream error';
      }
    }

    const normalizedDetail = (
      typeof detailFromBody === 'string' ? detailFromBody : JSON.stringify(detailFromBody)
    )
      .replace(/\s+/g, ' ')
      .trim();

    const statusToReturn = response.status >= 400 && response.status < 500 ? response.status : 502;
    let hint = normalizedDetail;
    if (response.status === 404) {
      hint = `${normalizedDetail} — verify MAIL_BRIDGE_URL points to the backend host serving /api/mail/bridge/admin-dispatch`;
    } else if (response.status === 405) {
      hint = `${normalizedDetail} — upstream server rejected POST on /api/mail/bridge/admin-dispatch; check that MAIL_BRIDGE_URL points to the Mail Bridge API host (or proxy /api/ in nginx) rather than a static webmail/frontend site`;
    }

    throw new MailBridgeError(
      `Email dispatch failed (HTTP ${response.status})`,
      statusToReturn,
      hint,
      activeEndpoint
    );
  }

  if (parsedBody?.ok !== true || parsedBody?.accepted === false || parsedBody?.partial === true) {
    throw new MailBridgeError(
      'Email submission not fully confirmed.',
      502,
      'The relay did not confirm complete acceptance. Check the mail queue before retrying.',
      activeEndpoint
    );
  }
  return parsedBody;
}

export function buildAdminNotificationFragment(input: ContactSubmissionInput): string {
  const safeFirstName = escapeHtml(input.firstName);
  const safeLastName = escapeHtml(input.lastName);
  const safeEmail = escapeHtml(input.email);
  const safePhone = escapeHtml(input.phoneNumber);
  const safeTelHref = escapeHtml(sanitizeTelHref(input.phoneNumber));
  const safeSubject = escapeHtml(input.subject);
  const safeMessage = escapeHtml(input.message);

  return `
<h2 style="margin: 0 0 12px 0; font-size: 20px; color: #0c1c38;">
  ${input.isBdmApplication ? 'New Freelance BDM Application' : 'New Consultation Inquiry'}
</h2>
<p style="margin: 0 0 20px 0; font-size: 15px; color: #475569; line-height: 1.6;">
  ${
    input.isBdmApplication
      ? 'A new Freelance Business Development Manager (BDM) application has been received via racforge.com/careers. Please review the applicant details below:'
      : 'A new consultation inquiry has been received via racforge.com. Please review the details below:'
  }
</p>
<table style="width: 100%; border-collapse: collapse; margin-bottom: 22px; font-size: 14px;">
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; width: 34%; color: #0c1c38;">First Name:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #334155;">${safeFirstName}</td>
  </tr>
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0c1c38;">Last Name:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #334155;">${safeLastName}</td>
  </tr>
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0c1c38;">Email Address:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #334155;"><a href="mailto:${safeEmail}" style="color: #00a896; text-decoration: none; font-weight: 600;">${safeEmail}</a></td>
  </tr>
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0c1c38;">Phone Number:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #334155;"><a href="tel:${safeTelHref}" style="color: #00a896; text-decoration: none; font-weight: 600;">${safePhone}</a></td>
  </tr>
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0c1c38;">Subject:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: 600; color: #0c1c38;">${safeSubject}</td>
  </tr>
  <tr>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; font-weight: bold; color: #0c1c38;">Portal Source:</td>
    <td style="padding: 10px 0; border-bottom: 1px solid #e2e8f0; color: #334155;">${escapeHtml(input.portal)}</td>
  </tr>
</table>
<div style="margin-top: 20px;">
  <h3 style="margin: 0 0 10px 0; color: #0c1c38; font-size: 15px;">
    ${input.isBdmApplication ? 'Applicant Profile &amp; Notes:' : 'Inquiry Message:'}
  </h3>
  <div style="background-color: #f8fafc; border-left: 4px solid #00a896; padding: 16px 18px; border-radius: 6px; white-space: pre-wrap; color: #334155; line-height: 1.65; font-size: 14px;">${safeMessage}</div>
</div>
`.trim();
}

export function buildUserConfirmationFragment(input: ContactSubmissionInput): string {
  const safeFirstName = escapeHtml(input.firstName);
  const safeSubject = escapeHtml(input.subject);

  if (input.isBdmApplication) {
    return `
<p style="font-size: 16px; margin: 0 0 14px 0; color: #0c1c38; font-weight: bold;">Dear ${safeFirstName},</p>
<p style="font-size: 15px; margin: 0 0 16px 0; color: #475569; line-height: 1.65;">
  Thank you for applying for the <strong>Freelance Business Development Manager (BDM)</strong> position at RAC Forge Private Limited. We have received your application (<strong>${safeSubject}</strong>).
</p>
<div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 16px 18px; margin: 18px 0;">
  <p style="margin: 0; font-size: 14px; color: #0f172a; line-height: 1.6;">
    <strong>What happens next — please be patient:</strong> Our onboarding team will review your profile and contact you soon. Because we receive a large volume of applications daily, it may take some time to get back to every applicant. We truly appreciate your patience.
  </p>
</div>
<h3 style="margin: 24px 0 12px 0; font-size: 16px; color: #0c1c38; border-bottom: 1px solid #e2e8f0; padding-bottom: 8px;">
  Job Description: Freelance Business Development Manager (BDM)
</h3>
<table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 14px;">
  <tr>
    <td style="padding: 8px 0; color: #0c1c38; font-weight: bold; width: 34%; vertical-align: top;">Role Title:</td>
    <td style="padding: 8px 0; color: #475569;">Business Development Manager (BDM)</td>
  </tr>
  <tr>
    <td style="padding: 8px 0; color: #0c1c38; font-weight: bold; vertical-align: top;">Engagement Type:</td>
    <td style="padding: 8px 0; color: #475569;">Independent Freelance (Flexible / Remote)</td>
  </tr>
  <tr>
    <td style="padding: 8px 0; color: #0c1c38; font-weight: bold; vertical-align: top;">Compensation:</td>
    <td style="padding: 8px 0; color: #475569;">Commission-based — earn commissions on every regulatory, QMS, testing, or engineering service you sell</td>
  </tr>
</table>
<p style="margin: 0 0 8px 0; font-size: 14px; font-weight: bold; color: #0c1c38;">Key Responsibilities:</p>
<ul style="margin: 0 0 18px 0; padding-left: 20px; font-size: 14px; color: #475569; line-height: 1.6;">
  <li style="margin-bottom: 6px;">Identify and engage medical device manufacturers, importers, MedTech startups, and SaMD teams requiring CDSCO licensing (MD-5/9/14/15), USFDA 510(k)/De Novo, EU MDR &amp; CE Marking, ISO 13485 QMS, Biocompatibility/IEC testing, or Cleanroom/HVAC engineering.</li>
  <li style="margin-bottom: 6px;">Work opportunities from RAC Forge&rsquo;s <strong>Sales Leads Pool</strong> on <a href="https://crm.racforge.com/" style="color: #00a896; text-decoration: none; font-weight: 600;">crm.racforge.com</a> as well as your own network to close service mandates.</li>
  <li style="margin-bottom: 6px;">Coordinate smooth client handovers to our Operations team, who handle technical delivery and share live project status updates with clients through the CRM.</li>
</ul>
<p style="margin: 0 0 8px 0; font-size: 14px; font-weight: bold; color: #0c1c38;">Onboarding Pathway:</p>
<ol style="margin: 0 0 20px 0; padding-left: 20px; font-size: 14px; color: #475569; line-height: 1.6;">
  <li style="margin-bottom: 6px;"><strong>Training:</strong> Complete structured sales and regulatory service training modules on <a href="https://training.racforge.com/" style="color: #00a896; text-decoration: none; font-weight: 600;">training.racforge.com</a>.</li>
  <li style="margin-bottom: 6px;"><strong>Assessments:</strong> Pass the required online assessments on the Training Portal.</li>
  <li style="margin-bottom: 6px;"><strong>Onboarding &amp; Commissions:</strong> After successful onboarding, gain access to the leads pool on <a href="https://crm.racforge.com/" style="color: #00a896; text-decoration: none; font-weight: 600;">crm.racforge.com</a> and start earning commissions on every service you sell.</li>
</ol>
<div style="background-color: #f0fdfa; border: 1px solid #99f6e4; border-radius: 8px; padding: 20px; margin: 22px 0; text-align: center;">
  <p style="margin: 0 0 10px 0; font-size: 15px; font-weight: bold; color: #0c1c38;">Agree with the Freelance BDM role? Start your training meanwhile!</p>
  <p style="margin: 0 0 16px 0; font-size: 14px; color: #334155; line-height: 1.6;">
    If you agree with the job description and freelance commission structure above, you can sign up on our Training Portal right away to begin your training modules and assessments while our team processes your application.
  </p>
  <a href="https://training.racforge.com/" style="display: inline-block; background-color: #00a896; color: #ffffff; text-decoration: none; font-weight: bold; font-size: 14px; padding: 12px 24px; border-radius: 6px;">
    Sign Up on Training Portal (training.racforge.com)
  </a>
</div>
<p style="color: #475569; font-size: 14px; margin: 0; line-height: 1.6;">
  If you have any questions or would like to share your resume or LinkedIn profile, simply reply to this email or write to <a href="mailto:info@racforge.com" style="color: #00a896; text-decoration: none; font-weight: 600;">info@racforge.com</a>.
</p>
`.trim();
  }

  return `
<p style="font-size: 16px; margin: 0 0 14px 0; color: #0c1c38; font-weight: bold;">Dear ${safeFirstName},</p>
<p style="color: #475569; font-size: 15px; margin: 0 0 14px 0; line-height: 1.65;">
  Thank you for contacting RAC Forge. We have successfully received your consultation inquiry regarding <strong>${safeSubject}</strong>.
</p>
<p style="color: #475569; font-size: 15px; margin: 0 0 14px 0; line-height: 1.65;">
  Our regulatory compliance and technical engineering team is reviewing your requirements and will reach back to you shortly.
</p>
<p style="color: #475569; font-size: 15px; margin: 0; line-height: 1.65;">
  If you have any urgent attachments or updates, please reply directly to this mail or contact us at <a href="mailto:info@racforge.com" style="color: #00a896; text-decoration: none; font-weight: 600;">info@racforge.com</a>.
</p>
`.trim();
}

export async function dispatchContactWorkflowEmails(input: ContactSubmissionInput): Promise<{
  adminEmailSent: boolean;
  userEmailSent: boolean;
}> {
  const adminRecipient = isNonEmptyEnv(process.env.ADMIN_NOTIFICATION_EMAIL)
    ? process.env.ADMIN_NOTIFICATION_EMAIL.trim()
    : 'support@racforge.com';

  const fullName = `${input.firstName} ${input.lastName}`.trim();

  const adminPayload: MailBridgePayload = {
    to_email: adminRecipient,
    to_name: input.isBdmApplication ? 'RAC Forge Careers Team' : 'RAC Forge Support Team',
    subject: input.isBdmApplication
      ? `Freelance BDM Application: ${fullName} (${input.subject})`
      : `Inquiry: ${input.subject} (${fullName})`,
    html_body: buildAdminNotificationFragment(input),
    portal: input.portal,
  };

  const userPayload: MailBridgePayload = {
    to_email: input.email,
    to_name: fullName,
    subject: input.isBdmApplication
      ? 'Application Received: Freelance Business Development Manager (BDM) — RAC Forge'
      : `We received your inquiry: ${input.subject}`,
    html_body: buildUserConfirmationFragment(input),
    portal: input.portal,
  };

  await dispatchViaMailBridge(adminPayload);
  await dispatchViaMailBridge(userPayload);

  return {
    adminEmailSent: true,
    userEmailSent: true,
  };
}
