import fs from 'fs';
import path from 'path';
import { createHash, randomUUID } from 'crypto';
import type { ContactSubmissionInput } from './mailBridge';

type Leg = 'admin' | 'user';
type State = 'pending' | 'attempting' | 'accepted' | 'uncertain';
type Delivery = { admin: State; user: State };
type Diagnostic = { code: string; upstreamStatus?: number };
type RecordEntry = { [key: string]: unknown; receiptId?: string; requestFingerprint?: string; createdAt?: string; delivery?: Delivery; deliveryDiagnostics?: Partial<Record<Leg, Diagnostic>> };
const retryWindow = 24 * 60 * 60 * 1000;

function readRecords(file: string): RecordEntry[] {
  try {
    const entries = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(entries) || entries.some(entry => !entry || typeof entry !== 'object' || Array.isArray(entry))) {
      throw new Error('Invalid enquiry storage format');
    }
    return entries;
  } catch (error: any) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

function saveRecords(file: string, records: RecordEntry[]) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  let fd: number | undefined;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify(records, null, 2), 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, file);
    const directoryFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function fingerprint(input: ContactSubmissionInput) {
  return createHash('sha256').update(JSON.stringify([
    input.firstName, input.lastName, input.email.toLowerCase(), input.phoneNumber,
    input.subject, input.message, input.portal, input.isBdmApplication
  ])).digest('hex');
}

function updateDelivery(file: string, receiptId: string, leg: Leg, state: State, diagnostic?: Diagnostic) {
  const entries = readRecords(file);
  const entry = entries.find(item => item.receiptId === receiptId);
  if (!entry?.delivery) throw new Error('Enquiry receipt not found');
  entry.delivery[leg] = state;
  if (diagnostic) {
    entry.deliveryDiagnostics ??= {};
    entry.deliveryDiagnostics[leg] = diagnostic;
  }
  saveRecords(file, entries);
}

// Only allowlisted diagnostic codes are recorded. Never retain upstream payloads,
// secrets, email addresses, provider response fragments or arbitrary exception text.
function classifyDispatchError(error: unknown): Diagnostic {
  if (!(error instanceof Error) || error.name !== 'MailBridgeError') return { code: 'unexpected_dispatch_error' };
  if (error.message === 'Email dispatch service is not configured on the server.') return { code: 'bridge_not_configured' };
  if (error.message === 'Email dispatch service URL is invalid.' || error.message === 'Email dispatch service must use HTTPS.') return { code: 'bridge_url_invalid' };
  if (error.message === 'Unable to reach the email dispatch service.') return { code: 'bridge_transport_failed' };
  if (error.message === 'Email dispatch acceptance could not be verified.') return { code: 'bridge_response_unverified' };
  const http = /^Email dispatch failed \(HTTP (\d{3})\)$/.exec(error.message);
  if (http) return { code: 'bridge_http_rejection', upstreamStatus: Number(http[1]) };
  return { code: 'bridge_error' };
}

function publicReceipt(entry: RecordEntry, duplicate: boolean) {
  const userEmailSent = entry.delivery?.user === 'accepted';
  const adminEmailSent = entry.delivery?.admin === 'accepted';
  return {
    success: true, storedInFirestore: false, storedLocally: true,
    receiptId: entry.receiptId, duplicate,
    emailSent: userEmailSent && adminEmailSent, userEmailSent, adminEmailSent,
    deliveryStatus: userEmailSent && adminEmailSent ? 'accepted' : 'unconfirmed',
    portal: entry.portal,
    message: userEmailSent && adminEmailSent
      ? 'Submission received and notifications accepted for dispatch.'
      : 'Submission safely received. Email confirmation is not yet verified. Do not resubmit.'
  };
}

// One systemd Node process owns the local JSON store. All read/modify/write
// operations are synchronous; no await occurs before the durable receipt exists.
// A repeated identical submission within 24 hours returns the original receipt.
// Attempts with ambiguous results are never resent automatically.
export async function submitLocalContact(
  input: ContactSubmissionInput,
  directory: string,
  dispatch: (leg: Leg, input: ContactSubmissionInput) => Promise<unknown>
) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'contactInquiries.json');
  const entries = readRecords(file);
  const requestFingerprint = fingerprint(input);
  const now = Date.now();
  const existing = entries.find(entry => entry.requestFingerprint === requestFingerprint &&
    entry.receiptId && entry.delivery &&
    Number.isFinite(Date.parse(entry.createdAt || '')) &&
    now - Date.parse(entry.createdAt || '') >= 0 &&
    now - Date.parse(entry.createdAt || '') < retryWindow);
  if (existing) return publicReceipt(existing, true);

  const receiptId = randomUUID();
  const entry: RecordEntry = {
    firstName: input.firstName, lastName: input.lastName, email: input.email,
    phoneNumber: input.phoneNumber, subject: input.subject, message: input.message,
    inquiryType: input.isBdmApplication ? 'bdm_application' : 'consultation',
    portal: input.portal, createdAt: new Date(now).toISOString(),
    receiptId, requestFingerprint, delivery: { admin: 'pending', user: 'pending' }
  };
  entries.push(entry);
  saveRecords(file, entries);

  for (const leg of ['admin', 'user'] as const) {
    try {
      updateDelivery(file, receiptId, leg, 'attempting');
    } catch {
      // Never send without first durably recording the attempt.
      console.error('Contact notification attempt could not be recorded', { receiptId, leg });
      break;
    }
    let state: State = 'uncertain';
    let diagnostic: Diagnostic | undefined;
    try {
      await dispatch(leg, input);
      state = 'accepted';
    } catch (error) {
      diagnostic = classifyDispatchError(error);
      console.warn('Contact notification requires reconciliation', { receiptId, leg, ...diagnostic });
    }
    try {
      updateDelivery(file, receiptId, leg, state, diagnostic);
      entry.delivery![leg] = state;
    } catch {
      console.error('Contact notification result could not be recorded', { receiptId, leg });
      // The existing attempting state prevents an automatic resend.
      break;
    }
  }
  return publicReceipt(entry, false);
}
