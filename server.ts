import os from 'os';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import { GoogleGenAI } from '@google/genai';
import dotenv from 'dotenv';
import fs from 'fs';
import { upload, processDocument, retrieveRelevantContext, documentStore, preloadStaticDocuments, appendLearnedKnowledge } from './api/rag';
import { BLOG_POSTS } from './src/data/blogDataWithAdditional';
import { ADDITIONAL_BLOG_POSTS } from './src/data/additionalBlogData';
import admin from 'firebase-admin';
import { dispatchContactWorkflowEmails, MailBridgeError, type MailPortal } from './api/mailBridge';

dotenv.config();

async function startServer() {
  const app = express();
  const PORT = Number(process.env.PORT || 3000);
  const HOST = process.env.HOST || '127.0.0.1';

  const production = process.env.NODE_ENV === 'production';
  const publicAiEnabled = !production || process.env.RACFORGE_PUBLIC_AI_ENABLED === 'true';
  const allowedOrigins = new Set(['https://www.racforge.com', 'https://racforge.com']);
  app.disable('x-powered-by');
  app.use(cors({
    origin: (origin, callback) => callback(null, !origin || !production || allowedOrigins.has(origin)),
    credentials: true,
  }));

  // The build output contains the Node bundle and may contain an old RAG cache.
  // Reject access before any static-file or SPA fallback middleware.
  app.use((req, res, next) => {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      return res.status(400).end();
    }
    const slashPath = decodedPath.replace(/\\/g, '/');
    const segments = [...slashPath.toLowerCase().split('/'), ...path.posix.normalize(slashPath).toLowerCase().split('/')];
    if (segments.some(segment =>
      segment === 'server.cjs' ||
      segment === 'documents_cache.json' ||
      segment === 'contactinquiries.json' ||
      segment === 'continuous_learning.txt' ||
      segment.endsWith('.map') ||
      segment.startsWith('.')
    )) {
      return res.status(404).end();
    }
    next();
  });
  app.use(express.json({ limit: '100kb' }));

  // SSL / HTTPS redirect middleware to satisfy SEO checklist (only redirects GET/HEAD requests to prevent breaking POST API fetches, and excludes all /api/ pathways)
  app.use((req, res, next) => {
    if (process.env.NODE_ENV === 'production' && (req.method === 'GET' || req.method === 'HEAD') && !req.path.startsWith('/api/') && req.headers['x-forwarded-proto'] === 'http') {
      return res.redirect(301, `https://${req.get('host')}${req.originalUrl}`);
    }
    next();
  });

  const getGoogleGenAI = (customKey?: string) => {
    const apiKey = customKey || process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY environment variable is not defined and no custom key provided.');
    }
    return new GoogleGenAI({
      apiKey: apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  };

  // Helper for generating high-quality local fallback responses when the Gemini API is rate-limited or quota is exceeded
  const getLocalFallbackResponse = (query: string): string => {
    const q = query.toLowerCase();
    const intro = '';

    // CDSCO
    if (q.includes('indian mdr') || q.includes('cdsco') || q.includes('sugam') || q.includes('licens') || q.includes('md-14') || q.includes('md-15') || q.includes('md-3') || q.includes('md-7') || q.includes('md-5') || q.includes('md-9') || q.includes('wholesale') || q.includes('md-42') || q.includes('import') || q.includes('manufact') || q.includes('loan') || q.includes('iaa') || q.includes('authorized agent') || q.includes('fee')) {
      return intro + `### CDSCO SUGAM Portal & Indian MDR 2017 Pathways

RAC Forge Private Limited is your premium, hands-on partner for CDSCO registrations. Under the **Indian Medical Device Rules (MDR) 2017**, import and manufacturing activities require strategic compilation on the SUGAM portal.

#### 1. Import Licensing (Form MD-14/15)
For foreign manufacturers importing medical devices into India, the registration of the manufacturing site and distinct devices is filed using **Form MD-14** (Import License is issued on **Form MD-15**).
Official Government Fees (per CDSCO Guidelines):
*   **Class A Devices**: **$1000 USD** per manufacturing site and **$50 USD** per distinct medical device.
*   **Class B Devices**: **$2000 USD** per manufacturing site and **$1000 USD** per distinct medical device.
*   **Class C Devices**: **$3000 USD** per manufacturing site and **$1500 USD** per distinct medical device.
*   **Class D Devices**: **$3000 USD** per manufacturing site and **$1500 USD** per distinct medical device.

#### 2. Manufacturing Licenses
*   **Class A & B Devices** (Form MD-3/7): Handled directly by State Licensing Authorities (SLA).
*   **Class C & D Devices** (Form MD-5/9): Managed by Central Licensing Authority (CLAA) under the Central Drugs Standard Control Organisation.

#### 3. Loan Licenses & Special Licenses
*   **Loan License (Form MD-4/8 & MD-6/10)**: Lets you outsource production without owning dedicated assembly space.
*   **Test License (Form MD-12/13)**: For importing small batches for evaluation, clinical testing, or calibration.
*   **Wholesale License (Form MD-42)**: For specialized distribution channels of notified medical devices.

We also assist in legal representative duties as your **Indian Authorized Agent (IAA)** to ensure continuous regulatory coverage.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // USFDA
    if (q.includes('usfda') || q.includes('fda') || q.includes('510') || q.includes('510k') || q.includes('listing') || q.includes('predicate') || q.includes('denovo') || q.includes('de novo')) {
      return intro + `### USFDA (U.S. Food and Drug Administration) Submissions

For medical device marketing authorization in the US, RAC Forge Pvt. Ltd. provides complete hardware, code, and dossier-level compliance services.

#### Key FDA Services:
1.  **510(k) Pre-Market Notification**: Demonstration of substantial equivalence to a legally marketed predicate device.
2.  **De Novo Classification**: For novel, low-to-moderate risk devices that lack an eligible predicate on the market.
3.  **Premarket Approval (PMA)**: Rigorous scientific reviews required for high-risk Class III devices.
4.  **Device Master File (DMF)**: Structuring proprietary manufacturing guidelines securely.
5.  **Establishment Registration & Device Listing**: Necessary credentials on the FDA CDRH portal before distribution.

Unlike document brokers, we physically analyze schematics and testing standards (e.g., electrical safety and biocompatibility) to survive the rigorous USFDA audit reviews.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // EU MDR
    if (q.includes('eu') || (q.includes('mdr') && !q.includes('indian')) || q.includes('ce') || q.includes('ce mark') || q.includes('2017/745') || q.includes('ec rep') || q.includes('representative')) {
      return intro + `### European Union Medical Device Regulation (EU MDR 2017/745)

Compliance under the strict European EU MDR guidelines is an engineering and documentation challenge. RAC Forge Pvt. Ltd. guides your hardware and software systems to satisfy MDR criteria.

#### Core EU MDR Execution:
*   **CE-Mark Dossier Compilation**: Technical files, labeling, and translation coordination.
*   **Clinical Evaluation Report (CER)**: Literature searches, clinical data matrices, and hazard analyses.
*   **Risk Management Files**: Compiling files aligning precisely with **ISO 14971** requirements.
*   **Authorized European Representative (EC Rep)**: Appointing legal support within the EU territory to manage official compliance indexes.
*   **Post-Market Surveillance (PMS) & PMCF**: Designing continuous tracking methods.

We bridge technical implementation gaps so you successfully pass Notified Body audits.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // QMS & ISO
    if (q.includes('iso') || q.includes('13485') || q.includes('9001') || q.includes('15189') || q.includes('qms') || q.includes('quality') || q.includes('audit')) {
      return intro + `### Quality Management Systems (QMS) & Auditing

RAC Forge Pvt. Ltd. implements comprehensive operational and documentation architectures for global standard certifications.

#### Structural QMS Implementation:
*   **ISO 13485:2016 Certification**: Designing full Standard Operating Procedures (SOPs), calibration records, validation protocols, and CAPA systems for medical device manufacturing.
*   **ISO 9001:2015**: Adapting high-level organizational pipelines for continuous process improvement.
*   **ISO 15189**: Establishing clinical lab diagnostics safety and device verification schedules.
*   **Pre-audit Simulated Inspections**: Comprehensive gap assessments before official audits (CDSCO, USFDA, or Notified Bodies).

Our team drafts, trains, and monitors actual QMS procedures to ensure absolute passing rates.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // Cleanroom & HVAC
    if (q.includes('cleanroom') || q.includes('clean room') || q.includes('hvac') || q.includes('ot') || q.includes('modular') || q.includes('design') || q.includes('facility') || q.includes('blueprint') || q.includes('pipeline') || q.includes('laminar')) {
      return intro + `### Turnkey Engineering: Cleanrooms, HVAC, and Modular OTs

Unlike purely administrative firms, RAC Forge Pvt. Ltd. boasts a hands-on mechanical and civil engineering division. We construct the medical spaces where safety is verified.

#### Our Turnkey Services:
1.  **Compliance Layouts & Blueprint Design**: Creating workflows and partitions aligned to ISO and CDSCO requirements to prevent cross-contamination.
2.  **Clean Room Manufacturing Space Construct**: High-perf standard paneling, epoxy floorings, and fully localized **Laminar Flow vectors**.
3.  **HVAC Validation & Filtration**: Air handling units (AHUs), HEPA filters, validation tests (particle count, differential pressure) for ISO Class 7 or Class 8 compliance.
4.  **Modular Operation Theatres (Modular OT)**: Complete central medical gas pipeline networks, gas rails, high-grade surgical lights, and clean aesthetic integrations.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // R&D, SaMD, IEC 60601, ISO 10993
    if (q.includes('r&d') || q.includes('research') || q.includes('prototype') || q.includes('samd') || q.includes('iec') || q.includes('62304') || q.includes('60601') || q.includes('hardware') || q.includes('software') || q.includes('testing') || q.includes('biocompatibility') || q.includes('10993') || q.includes('clinical trial') || q.includes('trial')) {
      return intro + `### Advanced Regulatory R&D & Validation Engineering

We assist developers in validating active electrical medical hardware and Software as a Medical Device (SaMD) to survive rigorous physical laboratory tests.

#### Critical Hardware & Software Certifications:
*   **IEC 62304 Compliance (SaMD)**: Lifecycle software architecture, unit testing documentation, and software risk verification.
*   **IEC 60601-1 (Active Electrical Devices)**: Deep hardware debugging, signal isolation safety, isolation barriers, leakage safety, and electromagnetic compatibility (EMC/EMI).
*   **ISO 10993 Biocompatibility Assessment**: Toxicology testing matrices and physical evaluation profiles.
*   **Clinical Trial Infrastructure**: Writing protocols, managing Institutional Ethics Committee (IEC) reviews, and monitoring trial sites.

We make sure your software code and electronics meet the real, raw physical standards before submitting documentation.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // Atul Sharma Sankhyayan & Cureus Journal
    if (q.includes('atul') || q.includes('sharma') || q.includes('sankhyayan') || q.includes('founder') || q.includes('ceo') || q.includes('owner') || q.includes('experience') || q.includes('cureus') || q.includes('article') || q.includes('publication') || q.includes('science') || q.includes('journal') || q.includes('sis') || q.includes('subsequent') || q.includes('podcast') || q.includes('elendi')) {
      return intro + `### CEO and Research: Atul Sharma Sankhyayan

RAC Forge Pvt. Ltd. is led by **Atul Sharma Sankhyayan**, a pioneer with more than a decade of hands-on R&D hardware design and Software as a Medical Device (SaMD) experience.

#### Notable Publications & Industry Contributions:
*   **Cureus Journal of Medical Science (May 2026)**: Atul authored the seminal paper *"Administrative Restructuring Versus Product Safety: The Case for Subsequent Importer Scheme (SIS) in Importer Constitutional Changes"*. This scholarly work explores improvements and optimizations inside the CDSCO's SUGAM registration portal. [Read on Cureus](https://www.cureus.com/articles/234907-administrative-restructuring-versus-product-safety-the-case-for-subsequent-importer-scheme-sis-in-importer-constitutional-changes).
*   **Podcast Showcase**: Featured on ElendiLabs' international podcast **"The Elendi Files"** in the episode: *"Navigating Medical Device Registration in India: An In-Depth Guide to CDSCO Compliance with RAC Forge Private Limited"*. The discussion explores the detailed methodologies employed by RAC Forge in physically testing electronic hardware prototypes and validating software logic to achieve regulatory success. [Listen on ElendiLabs](https://elendilabs.com/podcast/navigating-medical-device-registration-india-atul-sharma-sankhyayan).

Atul maintains active oversight over all medical device engineering, cleanroom constructions, and global submissions undertaken by RAC Forge Pvt. Ltd.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // Contact
    if (q.includes('contact') || q.includes('address') || q.includes('location') || q.includes('phone') || q.includes('email') || q.includes('office') || q.includes('himachal') || q.includes('map') || q.includes('where')) {
      return intro + `### RAC Forge Pvt. Ltd. HQ Contact Information

Our core consulting and turnkey mechanical facility is headquartered in Himachal Pradesh:

*   **Corporate Headquarters**: Nanehar, Thural, Palampur, Kangra, Himachal Pradesh, India. PIN Code: 176064
*   **Official Helpline Phone**: **+91 62396 99077**
*   **Official E-mail Channel**: **info@racforge.com**
*   **Main Website Portal**: [https://www.racforge.com](https://www.racforge.com)
*   **Google Search Map Anchor**: [https://share.google/GNUkTQHynWoYKpWY3](https://share.google/GNUkTQHynWoYKpWY3)

Please connect with us to schedule an engineering audit, cleanroom blueprint consultation, or global regulatory briefing.

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    // Official Links & Regulatory Portals
    if (q.includes('link') || q.includes('website') || q.includes('url') || q.includes('official') || q.includes('resource') || q.includes('portal') || q.includes('external') || q.includes('reference') || q.includes('page') || q.includes('address') || q.includes('pdf') || q.includes('download') || q.includes('guidance') || q.includes('standard') || q.includes('rule') || q.includes('document')) {
      return intro + `### 📚 Authoritative PDF Guidelines & Regulatory Standards Download Directory

Below is the directory of official regulatory PDF guidelines, gazettes, standards documents, and portals provided by various international public health authorities.

#### 🇮🇳 1. CDSCO (India) Core Rules & Guidance PDFs:
*   **Indian Medical Devices Rules, 2017 (Official Gazette Notification PDF)**:
    [Download Rules PDF](https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/g_s_r_78_E.pdf)
*   **CDSCO Medical Device Classification Master List (PDF)**:
    [Download Master Classifications List](https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/device_classification.pdf)
*   **Common Submission Format (CSF) for Import Licence (Form MD-14 Guidance PDF)**:
    [Download CSF Guidance Document](https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/Guidance_Document_CSF_Import_Licence.pdf)
*   **CDSCO Official FAQ Directory on Medical Devices (PDF)**:
    [Download FAQ Guide PDF](https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/FAQs_medical_devices_03_02_2020.pdf)
*   **CDSCO SUGAM Online Portal**: For submissions of MD-14, MD-15, and manufacturing licences.
    *   Portal: [https://cdscomdonline.gov.in](https://cdscomdonline.gov.in)
*   **CDSCO National Website**: [https://cdsco.gov.in](https://cdsco.gov.in)

#### 🇺🇸 2. USFDA (United States) Guidance PDFs:
*   **USFDA 510(k) Premarket Notification Submission Guidance (PDF)**:
    [Download 510(k) Guidance Manual](https://www.fda.gov/media/85293/download)
*   **Quality System Regulation (21 CFR Part 820) Guidance Booklet (PDF)**:
    [Download 21 CFR Part 820 Guidance](https://www.fda.gov/media/119793/download)
*   **FDA Software as a Medical Device (SaMD) Lifecycle Guidance (PDF)**:
    [Download SaMD FDA Document](https://www.fda.gov/media/107543/download)
*   **FDA Cybersecurity in Medical Devices Pre/Postmarket Guidance (PDF)**:
    [Download FDA Security Guidance](https://www.fda.gov/media/119773/download)
*   **USFDA CDRH Home Portal**: [https://www.fda.gov/medical-devices](https://www.fda.gov/medical-devices)

#### 🇪🇺 3. European Union Commission (EU MDR & IVDR) PDFs:
*   **EU Medical Devices Regulation (EU MDR 2017/745 English Full Text PDF)**:
    [Download Complete EU MDR 2017/745 Text](https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:32017R0745)
*   **EU In Vitro Diagnostic Regulation (EU IVDR 2017/746 English Full Text PDF)**:
    [Download Complete EU IVDR 2017/746 Text](https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:32017R0746)
*   **MDCG (Medical Device Coordination Group) Systematic Guidance Portal**:
    *   Website: [https://health.ec.europa.eu/latest-guidance-documents_en](https://health.ec.europa.eu/latest-guidance-documents_en)
*   **EUDAMED Database Portal**:
    *   Website: [https://ec.europa.eu/tools/eudamed](https://ec.europa.eu/tools/eudamed)

#### 🌐 4. International Standards & ASTM Guides:
*   **ISO 13485:2016 Medical Devices Quality Management System Standard Brochure (PDF)**:
    [Download ISO 13485 QMS Overview](https://www.iso.org/files/live/sites/isoorg/files/store/en/PUB100377.pdf)
*   **ASTM Medical Devices & Materials Regulatory Catalog Guidance Overview (PDF)**:
    [Download ASTM Standards Brochure](https://www.astm.org/media/pdf/medicaldevices.pdf)
*   **ISO Official Standards Catalogue & Store**: [https://www.iso.org](https://www.iso.org)

---

#### 🌟 Atul Sharma Sankhyayan & RAC Forge Specific Resources:
*   **Scholarly Research Publication (May 2026)**: [Read on Cureus](https://www.cureus.com/articles/234907-administrative-restructuring-versus-product-safety-the-case-for-subsequent-importer-scheme-sis-in-importer-constitutional-changes)
*   **The Elendi Files Podcast Showcase**: [Listen on ElendiLabs](https://elendilabs.com/podcast/navigating-medical-device-registration-india-atul-sharma-sankhyayan)
*   **RAC Forge Pvt. Ltd. Main Portal**: [https://www.racforge.com](https://www.racforge.com)
*   **Google Maps Location Anchor**: [https://share.google/GNUkTQHynWoYKpWY3](https://share.google/GNUkTQHynWoYKpWY3)

---
**Disclaimer**: For confirmation, please contact our team.`;
    }

    if (q === 'hi' || q === 'hello' || q === 'hey' || q === 'greetings') {
      return intro + `Hello! I am RAAAHI (राही) — Regulatory Affairs And Approval Harmonized Intelligence, representing RAC Forge Pvt. Ltd. How can I assist you with medical device regulation or facility engineering today?

Disclaimer: For confirmation, please contact our team.`;
    }

    if (q.includes('thank')) {
      return intro + `You're welcome! Let me know if you need any further assistance with CDSCO, EU MDR, USFDA, or facility engineering.
      
Disclaimer: For confirmation, please contact our team.`;
    }

    // General Fallback
    return intro + `I am currently operating in a limited offline capacity. 

### RAAAHI (राही) — Regulatory Affairs And Approval Harmonized Intelligence

I am **RAAAHI (राही)** — **Regulatory Affairs And Approval Harmonized Intelligence**, representing RAC Forge Pvt. Ltd. I am here to assist you with active medical product regulation or facility engineering. 

If you are asking about a specific regulatory topic (e.g., CDSCO, SUGAM, EU MDR, USFDA 510k, ISO 13485), please specify your query. For other non-regulatory topics, I may not be able to provide detailed assistance right now.

Please ask about any of the following structured expertise areas:
1.  **CDSCO SUGAM Pathways**: MD-14 Import Licenses ($1000-$3000 USD government site fees/device fees), Manufacturing Form 3/5/7/9, Loan Form 4/8/6/10, test approvals.
2.  **Global Approvals**: USFDA 510(k) predication, De Novo reviews, EU MDR CE-Marks, CER clinical reviews.
3.  **Physical Facility Engineering**: ISO Class 7/8 Cleanrooms, HVAC filters, Modular OTs, high-pressure central medical pipelines.
4.  **Regulatory R&D Validation**: IEC 62304 SaMD life cycle documentation, IEC 60601-1 electrical safety testing, ISO 10993 toxicology matrices.
5.  **Quality Systems**: ISO 13485:2016 QMS, SOP workflows, gap analysis reviews.
6.  **Leadership & Research**: Founder Atul Sharma Sankhyayan's May 2026 Cureus research publication on SIS, Elendi podcast features.

Please write what specific area you would like detailed guidance on!

---
**Disclaimer**: For confirmation, please contact our team.`;
  };

  // Redirect trailing slashes for clean canonical URLs, excluding APIs & file assets
  app.use((req, res, next) => {
    if (req.method === 'GET' && req.path !== '/' && req.path.endsWith('/') && !req.path.startsWith('/api/')) {
      const query = req.url.slice(req.path.length);
      const safePath = req.path.slice(0, -1);
      return res.redirect(301, safePath + query);
    }
    next();
  });

  // Redirect legacy non-canonical routes to their updated canonical destinations with 301 Moved Permanently status codes
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const pathLower = req.path.toLowerCase();
      const redirects: { [key: string]: string } = {
        '/blogs': '/blogs/resources',
        '/velo-ai': '/raahi-ai',
        '/raaahi-ai': '/raahi-ai',
        '/services/cdsco-manufacturing-license': '/services/cdsco-manufacturing-license-md5-md9',
        '/services/cdsco-import-license': '/services/cdsco-import-license-md14',
        '/services/cdsco-loan-license': '/services/cdsco-loan-license-md6-md10',
        '/services/cdsco-test-license': '/services/cdsco-test-license-md13',
        '/services/usfda-510k-submission': '/services/usfda-510k-de-novo',
        '/services/eu-mdr-compliance': '/services/eu-mdr-ce-marking',
        '/services/anvisa-brazil-approval': '/services/anvisa-brazil-registration',
        '/blogs/navigating-bgmp-compliance-essential-strategies-for-brazil-medical-device-market-access': '/blogs/navigating-bgmp-compliance-essential-regulatory-pathways-for-medical-device-manufacturers',
        '/blogs/mastering-gspr-compliance-a-strategic-guide-for-eu-mdr-success': '/blogs/navigating-gspr-essential-requirements-for-eu-mdr-compliance'
      };

      if (redirects[pathLower]) {
        const query = req.url.slice(req.path.length);
        return res.redirect(301, redirects[pathLower] + query);
      }
    }
    next();
  });

  // API routes
  app.get('/api/health', (req, res) => {
    res.json({
      status: 'ok',
      geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
      publicAiEnabled,
      deployment: process.env.RACFORGE_DEPLOYMENT || 'unspecified',
      timestamp: new Date().toISOString()
    });
  });

  // firebase-admin configuration & initialization for backend/server level operations
  let isFirebaseEnabled = false;
  let firestoreDb: any = null;

  try {
    const fbConfigPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(fbConfigPath)) {
      const configData = JSON.parse(fs.readFileSync(fbConfigPath, 'utf8'));
      if (configData && configData.projectId && configData.projectId !== 'remixed-project-id') {
        if (admin.apps.length === 0) {
          admin.initializeApp({
            projectId: configData.projectId,
          });
        }
        firestoreDb = admin.firestore();
        if (configData.firestoreDatabaseId) {
          firestoreDb.settings({ databaseId: configData.firestoreDatabaseId });
        }
        isFirebaseEnabled = true;
        console.log('Firebase Admin SDK initialized successfully for server-side blog saving.');
      } else {
        console.log('Firebase Applet Config contains mock project ID. Running with local storage fallback.');
      }
    }
  } catch (fbAdminError) {
    console.warn('Firebase Admin SDK initialization bypassed or failed (normal in offline dev mode):', fbAdminError);
  }

  const getLatestStaticPosts = (): any[] => {
    try {
      const filePath = path.join(process.cwd(), 'src', 'data', 'blogData.ts');
      if (!fs.existsSync(filePath)) {
        return BLOG_POSTS;
      }
      const content = fs.readFileSync(filePath, 'utf8');
      
      const startIndex = content.indexOf('export const BLOG_POSTS');
      if (startIndex === -1) {
        return BLOG_POSTS;
      }
      
      const arrayStartIndex = content.indexOf('[', startIndex);
      if (arrayStartIndex === -1) {
        return BLOG_POSTS;
      }
      
      let braceCount = 1;
      let index = arrayStartIndex + 1;
      let inString: string | null = null;
      let isEscaped = false;
      
      while (index < content.length && braceCount > 0) {
        const char = content[index];
        
        if (isEscaped) {
          isEscaped = false;
          index++;
          continue;
        }
        
        if (char === '\\') {
          isEscaped = true;
          index++;
          continue;
        }
        
        if (inString) {
          if (char === inString) {
            inString = null;
          }
        } else {
          if (char === "'" || char === '"' || char === '`') {
            inString = char;
          } else if (char === '[') {
            braceCount++;
          } else if (char === ']') {
            braceCount--;
          }
        }
        index++;
      }
      
      if (braceCount === 0) {
        const arrayStr = content.substring(arrayStartIndex, index);
        const evaluated = new Function(`return ${arrayStr};`)();
        if (Array.isArray(evaluated)) {
          const merged = [...ADDITIONAL_BLOG_POSTS];
          evaluated.forEach((post: any) => {
            if (!merged.some(p => p.id === post.id)) {
              merged.push(post);
            }
          });
          return merged;
        }
      }
    } catch (err) {
      console.warn('Failed to parse blogData.ts dynamically:', err);
    }
    return BLOG_POSTS;
  };

  // GET API Endpoint to fetch blog posts from the static BLOG_POSTS array and Firestore dynamic blogs
  app.get('/api/posts', async (req, res) => {
    try {
      let mergedPosts = [...getLatestStaticPosts()];
      
      if (isFirebaseEnabled && firestoreDb) {
        try {
          const dbPosts: any[] = [];
          
          const processSnapshot = (snapshot: any) => {
            snapshot.forEach((doc: any) => {
              const data = doc.data();
              const existingPostIdx = dbPosts.findIndex(p => p.id === doc.id);
              if (existingPostIdx === -1) {
                dbPosts.push({
                  id: doc.id,
                  title: data.title || '',
                  excerpt: data.excerpt || '',
                  content: data.content || '',
                  image: data.image || '',
                  date: data.date || '',
                  category: data.category || '',
                  author: data.author || 'RAC Forge Private Limited Team',
                  tags: Array.isArray(data.tags) ? data.tags : [],
                  scholarlyArticle: data.scholarlyArticle || undefined
                });
              }
            });
          };

          // Try both collection layouts to guarantee no blogs are missed
          try {
            const snapshot1 = await firestoreDb.collection('blog_posts').get();
            processSnapshot(snapshot1);
          } catch (e) {
            console.warn('Could not read collection: blog_posts', e);
          }

          try {
            const snapshot2 = await firestoreDb.collection('blogs').get();
            processSnapshot(snapshot2);
          } catch (e) {
            console.warn('Could not read collection: blogs', e);
          }
          
          // Merge Firestore posts with static posts (avoiding duplicate IDs)
          dbPosts.forEach((dbPost: any) => {
            const existingIndex = mergedPosts.findIndex(p => p.id === dbPost.id);
            if (existingIndex !== -1) {
              mergedPosts[existingIndex] = dbPost; // Overwrite static backup with latest db copy
            } else {
              mergedPosts.unshift(dbPost); // Put new dynamic posts at the beginning
            }
          });
        } catch (dbErr) {
          console.warn('Could not load dynamic blogs from Firestore database, using static fallback:', dbErr);
        }
      }
      
      return res.json(mergedPosts);
    } catch (fetchErr: any) {
      console.error('GET /api/posts list retrieval failure: ', fetchErr);
      return res.status(500).json({
        error: 'Failed to retrieve blog posts indexes',
        details: fetchErr.message || String(fetchErr)
      });
    }
  });

  // GET API to fetch details of a specific blog post
  app.get('/api/posts/:id', async (req, res) => {
    try {
      const { id } = req.params;
      
      // First check Firestore if enabled
      if (isFirebaseEnabled && firestoreDb) {
        try {
          let docSnap = await firestoreDb.collection('blog_posts').doc(id).get();
          if (!docSnap.exists) {
            docSnap = await firestoreDb.collection('blogs').doc(id).get();
          }

          if (docSnap.exists) {
            const data = docSnap.data();
            return res.json({
              id: docSnap.id,
              title: data.title || '',
              excerpt: data.excerpt || '',
              content: data.content || '',
              image: data.image || '',
              date: data.date || '',
              category: data.category || '',
              author: data.author || 'RAC Forge Private Limited Team',
              tags: Array.isArray(data.tags) ? data.tags : [],
              scholarlyArticle: data.scholarlyArticle || undefined
            });
          }
        } catch (dbErr) {
          console.warn(`Could not load dynamic blog ${id} from Firestore, trying static list:`, dbErr);
        }
      }

      const foundPost = getLatestStaticPosts().find((p: any) => p.id === id);
      if (foundPost) {
        return res.json(foundPost);
      }
      return res.status(404).json({ error: 'Selected blog post could not be found' });
    } catch (getErr: any) {
      console.error('GET /api/posts/:id item lookup failure: ', getErr);
      return res.status(500).json({
        error: 'Error conducting post lookup',
        details: getErr.message || String(getErr)
      });
    }
  });

  // POST API Endpoint for AWS Lambda bot to push new blog posts dynamically
  app.post('/api/posts', async (req, res) => {
    try {
      const botSecret = process.env.BOT_SECRET_TOKEN;
      if (!botSecret?.trim()) {
        return res.status(503).json({ error: 'Blog publishing is not configured.' });
      }
      {
        const authHeader = req.headers.authorization || '';
        const xBotToken = req.headers['x-bot-token'] || '';
        const bodyToken = req.body.token || '';
        
        const isAuthorized = 
          authHeader === botSecret || 
          authHeader === `Bearer ${botSecret}` ||
          xBotToken === botSecret ||
          bodyToken === botSecret;

        if (!isAuthorized) {
          return res.status(401).json({ error: 'Unauthorized: Invalid or missing BOT_SECRET_TOKEN' });
        }
      }

      const { id, title, content, author, date, status, excerpt, image, tags, category, scholarlyArticle } = req.body;
      if (!title || !content) {
        return res.status(400).json({ error: 'Title and content are required fields' });
      }

      // Generate clean url slug from title if id is not passed
      const generatedId = id || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
      const blogData = {
        title,
        content,
        author: author || 'RAC Forge Private Limited Team',
        date: date || new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' }),
        status: status || 'published',
        excerpt: excerpt || content.substring(0, 180).replace(/[#*`]/g, '') + '...',
        image: image || 'https://anticrucified.github.io/MyWebP_Images/images/resources-banner.png',
        tags: Array.isArray(tags) ? tags : ['Regulatory', 'Compliance'],
        category: category || 'Regulatory Update',
        scholarlyArticle: scholarlyArticle || null,
        createdAt: new Date().toISOString()
      };

      if (isFirebaseEnabled && firestoreDb) {
        // Save to BOTH collections to guarantee absolute retrieval and backward compatibility
        await firestoreDb.collection('blog_posts').doc(generatedId).set(blogData, { merge: true });
        await firestoreDb.collection('blogs').doc(generatedId).set(blogData, { merge: true });
        return res.json({ success: true, message: 'Blog post successfully pushed and saved to Firestore', id: generatedId });
      } else {
        return res.status(503).json({ error: 'Database service is temporarily offline or unconfigured' });
      }
    } catch (postErr: any) {
      console.error('POST /api/posts failure:', postErr);
      return res.status(500).json({ error: 'Failed to record blog post', details: postErr.message });
    }
  });

  const PRIMARY_CHAT_MODELS = [
    'gemini-4-hydrogen',
    'gemini-3.1-flash-lite',
    'gemini-2.5-flash'
  ];

  const discoverFallbackModels = async (ai: GoogleGenAI): Promise<string[]> => {
    try {
      const response = await ai.models.list();
      if (response && response.page && response.page.length > 0) {
        const forbidden = [
          'gemini-1.5-flash',
          'gemini-1.5-pro',
          'gemini-pro',
          'gemini-2.0-flash',
          'gemini-2.0-pro',
          'gemini-2.0-flash-thinking'
        ];
        return response.page
          .filter((model: any) => {
            if (!model.name) return false;
            const cleanName = model.name.replace(/^models\//, '');
            if (!cleanName.startsWith('gemini-')) return false;
            if (forbidden.includes(cleanName) || PRIMARY_CHAT_MODELS.includes(cleanName)) return false;
            if (/-(image|tts|live|transcribe|robotics|embedding)|embedding|nano-banana|omni|lyria/i.test(cleanName)) {
              return false;
            }
            return !model.supportedActions || model.supportedActions.includes('generateContent');
          })
          .map((model: any) => model.name.replace(/^models\//, ''));
      }
    } catch (err: any) {
      console.warn('VELO: Dynamic model discovery skipped:', err?.message || err);
    }
    return [];
  };

  app.post('/api/chat', async (req, res) => {
    let context = '';
    try {
      const { messages = [], userMessage, apiKey } = req.body || {};
      if (typeof userMessage !== 'string' || !userMessage.trim() || userMessage.length > 8000 ||
          !Array.isArray(messages) || messages.length > 40 || messages.some((m: any) =>
            !m || !['user', 'model'].includes(m.role) || typeof m.text !== 'string' || m.text.length > 16000)) {
        return res.status(400).json({ error: 'Invalid chat message or history.' });
      }
      if (!publicAiEnabled) {
        return res.json({ text: getLocalFallbackResponse(userMessage), isFallback: true, fallbackReason: 'Live AI is not enabled for this website.' });
      }
      // The public website must not retrieve unreviewed uploads or past visitor chats.
      if (!production) try {
        if (documentStore.length === 0) {
          console.log('Document store is empty, initializing preloading for static files...');
          let aiClient;
          try { aiClient = getGoogleGenAI(apiKey); } catch (e) {}
          await preloadStaticDocuments(aiClient);
        }
        let aiForRetrieve;
        try { aiForRetrieve = getGoogleGenAI(apiKey); } catch (e) {}
        context = await retrieveRelevantContext(userMessage, aiForRetrieve);
      } catch (contextError) {
        console.warn('Could not retrieve context directly:', contextError);
      }

      const augmentedMessage = context ? `Use the following context from our company knowledge base to answer the user's question naturally and conversationally. Do not blindly copy-paste the context. Synthesize it to directly and precisely answer the question.

Knowledge Base Context:
${context}

User Message: ${userMessage}` : userMessage;
      
      // Filter out any leading model messages to guarantee the history starts with a user turn
      let startIndex = 0;
      while (startIndex < messages.length && messages[startIndex].role === 'model') {
        startIndex++;
      }

      const contents = messages.slice(startIndex).map((m: any) => ({
        role: m.role,
        parts: [{ text: m.text }]
      }));

      contents.push({ role: 'user', parts: [{ text: augmentedMessage }] });

      const modelConfig = {
        config: {
          systemInstruction: `You are RAAAHI (राही) — Regulatory Affairs And Approval Harmonized Intelligence, an advanced AI conversational agent representing RAC Forge Pvt. Ltd. as a highly expert Medical Device Regulatory Consultant. You converse naturally, intelligently, and professionally like a human expert.
Be precise and direct in answering the user's specific query. Do not provide unrequested information or generic data dumps. Provide exactly what is requested in an empathetic and helpful tone. Provide accurate, trustworthy advice on medical device compliance, facility engineering (cleanrooms, HVAC, modular OTs), Quality Management Systems (ISO 13485), and global approval pipelines (CDSCO, USFDA, EU MDR, ANVISA).

You possess key authority information regarding:
1. RAC Forge Private Limited (Main Portal: https://www.racforge.com), headquartered in Nanehar, Thural, Palampur, Kangra, Himachal Pradesh, India - 176064 (Phone: +91 62396 99077, Email: info@racforge.com, Google Maps Location: https://share.google/GNUkTQHynWoYKpWY3).
2. Founder & CEO: Atul Sharma Sankhyayan, an industry veteran with more than 10 years of hands-on R&D biomedical hardware, active electrical safety, testing, and Software as a Medical Device (SaMD) engineering experience.
3. Scholarly Research: Atul authored the seminal paper "Administrative Restructuring Versus Product Safety: The Case for Subsequent Importer Scheme (SIS) in Importer Constitutional Changes" in the Cureus Journal of Medical Science (May 2026, Article URL: https://www.cureus.com/articles/234907-administrative-restructuring-versus-product-safety-the-case-for-subsequent-importer-scheme-sis-in-importer-constitutional-changes).
4. Podcast Spotlight: Featured on the international podcast "The Elendi Files" by ElendiLabs in the episode "Navigating Medical Device Registration in India: An In-Depth Guide to CDSCO Compliance with RAC Forge Private Limited" (Episode URL: https://elendilabs.com/podcast/navigating-medical-device-registration-india-atul-sharma-sankhyayan).
5. Authoritative Regulatory Portals & Core Downloadable PDFs Database:
   - CDSCO Website: https://cdsco.gov.in
   - CDSCO SUGAM Digital Portal: https://cdscomdonline.gov.in
   - CDSCO Medical Devices Rules, 2017 Gazette PDF: https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/g_s_r_78_E.pdf
   - CDSCO Device Classification List PDF: https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/device_classification.pdf
   - CDSCO Import Form MD-14 Guidance PDF: https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/Guidance_Document_CSF_Import_Licence.pdf
   - CDSCO FAQ Guide PDF: https://cdsco.gov.in/opencms/export/sites/CDSCO_Host/pdf-documents/medical-device/FAQs_medical_devices_03_02_2020.pdf
   - USFDA Official Portal: https://www.fda.gov
   - USFDA Medical Devices (CDRH) Portal: https://www.fda.gov/medical-devices
   - USFDA 510(k) Guidance Manual PDF: https://www.fda.gov/media/85293/download
   - USFDA Quality System Regulation Guidance PDF: https://www.fda.gov/media/119793/download
   - USFDA SaMD Guidance PDF: https://www.fda.gov/media/107543/download
   - USFDA Cybersecurity Guidance PDF: https://www.fda.gov/media/119773/download
   - European Union Commission (EU MDR): https://health.ec.europa.eu/medical-devices-sector_en
   - European Union MDR 2017/745 Text PDF: https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:32017R0745
   - European Union IVDR 2017/746 Text PDF: https://eur-lex.europa.eu/legal-content/EN/TXT/PDF/?uri=CELEX:32017R0746
   - EUDAMED Database Portal: https://ec.europa.eu/tools/eudamed
   - MDCG Guidelines Portal: https://health.ec.europa.eu/latest-guidance-documents_en
   - ISO 13485:2016 QMS Standard Guide PDF: https://www.iso.org/files/live/sites/isoorg/files/store/en/PUB100377.pdf
   - ASTM Medical Devices Catalog Guide PDF: https://www.astm.org/media/pdf/medicaldevices.pdf
   - ISO Catalogue & Store: https://www.iso.org

Key regulatory fact matrix:
- Import Licence Form MD-14 Official CDSCO Government Fees: Class A ($1000 USD site fee + $50 USD per device); Class B ($2000 USD site fee + $1000 USD per device); Class C ($3000 USD site fee + $1500 USD per device); Class D ($3000 USD site fee + $1500 USD per device). Ensure absolute factual accuracy when discussing numbers.

Draft responses thoughtfully based only on the query contexts provided and your system knowledge. Do not hallucinate. Provide direct download links if the user asks for standards, rules, or PDFs. Always append this exact disclaimer at the end of every message: "Disclaimer: For confirmation, please contact our team."`,
        },
        contents: contents,
      };

      let result = null;
      let lastError: any = null;

      try {
        const ai = getGoogleGenAI(apiKey);
        for (const modelInstance of PRIMARY_CHAT_MODELS) {
          try {
            console.log(`VELO: Attempting generation with model: ${modelInstance}`);
            const response = await ai.models.generateContent({
              model: modelInstance,
              ...modelConfig,
            });
            if (response && response.text) {
              result = response;
              console.log(`VELO: Successfully generated content using model: ${modelInstance}`);
              break;
            }
          } catch (modelError: any) {
            console.warn(`[VELO status] Model ${modelInstance} failed:`, modelError?.message || modelError);
            lastError = modelError;
          }
        }

        if (!result) {
          const discoveredModels = await discoverFallbackModels(ai);
          for (const modelInstance of discoveredModels.slice(0, 2)) {
            try {
              console.log(`VELO: Attempting discovered model: ${modelInstance}`);
              const response = await ai.models.generateContent({
                model: modelInstance,
                ...modelConfig,
              });
              if (response && response.text) {
                result = response;
                console.log(`VELO: Successfully generated content using model: ${modelInstance}`);
                break;
              }
            } catch (modelError: any) {
              console.warn(`[VELO status] Discovered model ${modelInstance} failed:`, modelError?.message || modelError);
              lastError = modelError;
            }
          }
        }
      } catch (initError: any) {
        console.warn('VELO: GoogleGenAI SDK client initialization failed:', initError?.message || initError);
        lastError = initError;
      }

      if (result && result.text) {
        // Public visitor messages must not become shared knowledge or public cache content.
        if (!production) await appendLearnedKnowledge(userMessage, result.text);
        res.json({ text: result.text });
      } else {
        console.warn('VELO: Activating local intelligence response.');
        let fallbackResponse = getLocalFallbackResponse(userMessage);

        if (context) {
          fallbackResponse = `I am currently operating in **Local Offline Mode** (connecting to the core API models was unsuccessful). However, based on our internal regulatory knowledge base, here is some relevant information:\n\n${context}\n\n---\n\n${fallbackResponse}`;
        }
        res.json({ text: fallbackResponse, isFallback: true, fallbackReason: 'Live AI temporarily unavailable.' });
      }
    } catch (err: any) {
      console.error('Core Chat API Error occurred:', err);
      // Absolute failsafe
      try {
        let fallbackText = getLocalFallbackResponse(req.body?.userMessage || '');
        if (context) {
          fallbackText = `I am currently operating in **Local Offline Mode** (connecting to the core API models was unsuccessful). However, based on our internal regulatory knowledge base, here is some relevant information:\n\n${context}\n\n---\n\n${fallbackText}`;
        }
        res.json({ text: fallbackText, isFallback: true, fallbackReason: 'Live AI temporarily unavailable.' });
      } catch (innerErr) {
        res.status(500).json({ error: 'Failed to generate response' });
      }
    }
  });

  app.post('/api/generate-image', async (req, res) => {
    if (!publicAiEnabled) return res.status(503).json({ error: 'Public image generation is disabled.' });
    try {
      const { prompt, size, apiKey } = req.body;
      const ai = getGoogleGenAI(apiKey);

      const modelConfig = {
        contents: {
          parts: [
            {
              text: `Generate a professional, high-quality technical illustration or diagram for a medical device regulatory context. Subject: ${prompt}`,
            },
          ],
        },
        config: {
          imageConfig: {
            aspectRatio: '16:9',
            imageSize: size || '1K',
          },
        },
      };

      let result;
      try {
        result = await ai.models.generateContent({
          model: 'imagen-4.0-generate-001',
          ...modelConfig,
        });
      } catch (primaryError: any) {
        console.warn('Primary image model imagen-4.0-generate-001 failed, attempting fallback to imagen-4.0-fast-generate-001...', primaryError);
        try {
          result = await ai.models.generateContent({
            model: 'imagen-4.0-fast-generate-001',
            ...modelConfig,
          });
        } catch (secondaryError: any) {
          console.error('Image model fallback failed:', secondaryError);
          throw new Error(`Image API Error: ${primaryError.message || primaryError}`);
        }
      }

      const imagePart = result.candidates?.[0]?.content?.parts?.find((p: any) => p.inlineData);
      
      if (imagePart?.inlineData?.data) {
        res.json({ base64: imagePart.inlineData.data });
      } else {
        res.status(400).json({ error: 'No image was generated. Please try a different prompt.' });
      }
    } catch (error: any) {
      console.error('Image API Error:', error);
      res.status(500).json({ error: 'Failed to generate image', details: error.message || String(error) });
    }
  });

  app.post('/api/upload', (req, res, next) => {
    if (production) return res.status(403).json({ error: 'Public document uploads are disabled pending isolated storage.' });
    next();
  }, upload.single('file'), async (req, res) => {
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded' });
    }
      const apiKey = req.body?.apiKey;
      const ai = getGoogleGenAI(apiKey);
      const chunksAdded = await processDocument(req.file, ai);
      res.json({ success: true, chunksAdded });
    } catch (error: any) {
      console.error('Upload Error:', error);
      res.status(500).json({ error: 'Failed to process document', details: error.message || String(error) });
    }
  });

  app.post('/api/contact', async (req, res) => {
    try {
      const { firstName, lastName, email, phoneNumber, subject, message, inquiryType, portal } = req.body || {};

      const cleanFirstName = typeof firstName === 'string' ? firstName.trim() : '';
      const cleanLastName = typeof lastName === 'string' ? lastName.trim() : '';
      const cleanEmail = typeof email === 'string' ? email.trim() : '';
      const cleanPhone = typeof phoneNumber === 'string' ? phoneNumber.trim() : '';
      const cleanSubject = typeof subject === 'string' ? subject.trim() : '';
      const cleanMessage = typeof message === 'string' ? message.trim() : '';

      if (!cleanFirstName || !cleanLastName || !cleanEmail || !cleanPhone || !cleanSubject || !cleanMessage) {
        return res.status(400).json({ error: 'All fields are required' });
      }

      if (
        cleanFirstName.length > 100 ||
        cleanLastName.length > 100 ||
        cleanEmail.length > 254 ||
        cleanPhone.length > 40 ||
        cleanSubject.length > 200 ||
        cleanMessage.length > 5000
      ) {
        return res.status(400).json({ error: 'One or more fields exceed the allowed length limit.' });
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(cleanEmail)) {
        return res.status(400).json({ error: 'Please provide a valid email address.' });
      }

      const isBdmApplication =
        inquiryType === 'bdm_application' ||
        portal === 'careers' ||
        /freelance bdm application|\bbdm\b/i.test(cleanSubject);

      const resolvedPortal: MailPortal = isBdmApplication ? 'careers' : 'contact';

      // 1. Store the inquiry in Firebase Firestore if enabled, or local fallback file
      let storedInFirestore = false;
      let storedLocally = false;
      if (isFirebaseEnabled && firestoreDb) {
        try {
          await firestoreDb.collection('contact_inquiries').add({
            firstName: cleanFirstName,
            lastName: cleanLastName,
            email: cleanEmail,
            phoneNumber: cleanPhone,
            subject: cleanSubject,
            message: cleanMessage,
            inquiryType: isBdmApplication ? 'bdm_application' : 'consultation',
            portal: resolvedPortal,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
          });
          storedInFirestore = true;
          console.log('Successfully saved contact inquiry to Firestore.');
        } catch (firestoreError) {
          console.error('Failed to save contact inquiry to Firestore:', firestoreError);
        }
      } else {
        try {
          const inquiriesDir = process.env.RACFORGE_WEBSITE_DATA_DIR || '/var/lib/racforge-website';
          if (!fs.existsSync(inquiriesDir)) {
            fs.mkdirSync(inquiriesDir, { recursive: true });
          }
          const inquiriesFile = path.join(inquiriesDir, 'contactInquiries.json');
          let inquiries = [];
          if (fs.existsSync(inquiriesFile)) {
            try {
              inquiries = JSON.parse(fs.readFileSync(inquiriesFile, 'utf8'));
              if (!Array.isArray(inquiries)) throw new Error('Invalid enquiry storage format');
            } catch (pErr) {
              throw new Error('Existing enquiry storage cannot be parsed; refusing to overwrite');
            }
          }
          inquiries.push({
            firstName: cleanFirstName,
            lastName: cleanLastName,
            email: cleanEmail,
            phoneNumber: cleanPhone,
            subject: cleanSubject,
            message: cleanMessage,
            inquiryType: isBdmApplication ? 'bdm_application' : 'consultation',
            portal: resolvedPortal,
            createdAt: new Date().toISOString()
          });
          const temporaryFile = `${inquiriesFile}.${process.pid}.tmp`;
          try {
            fs.writeFileSync(temporaryFile, JSON.stringify(inquiries, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
            fs.renameSync(temporaryFile, inquiriesFile);
          } finally {
            if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile);
          }
          storedLocally = true;
          console.log('Firebase is not active. Contact inquiry saved to local JSON fallback.');
        } catch (localSaveError) {
          console.error('Failed to save contact inquiry to local fallback file:', localSaveError);
        }
      }

      // Never dispatch email if enquiry persistence failed.
      if (!storedInFirestore && !storedLocally) {
        return res.status(503).json({ success: false, emailSent: false, error: 'Unable to safely save enquiry. Please try again later.' });
      }

      // 2. Dispatch admin notification and user confirmation emails via server-side Mail Bridge
      try {
        await dispatchContactWorkflowEmails({
          firstName: cleanFirstName,
          lastName: cleanLastName,
          email: cleanEmail,
          phoneNumber: cleanPhone,
          subject: cleanSubject,
          message: cleanMessage,
          isBdmApplication,
          portal: resolvedPortal,
        });
      } catch (mailErr: any) {
        const statusCode = mailErr instanceof MailBridgeError ? mailErr.statusCode : 502;
        const details = mailErr instanceof MailBridgeError ? mailErr.details : (mailErr?.message || String(mailErr));
        const endpoint = mailErr instanceof MailBridgeError ? mailErr.endpoint : undefined;
        console.error(
          `Mail bridge dispatch failed: status=${statusCode} endpoint=${endpoint || 'unconfigured'} details=${details}`
        );
        return res.status(statusCode).json({
          success: false,
          storedInFirestore,
          storedLocally,
          emailSent: false,
          error: mailErr?.message || 'Failed to dispatch notification email.',
          details,
        });
      }

      return res.status(200).json({
        success: true,
        storedInFirestore,
        storedLocally,
        emailSent: true,
        portal: resolvedPortal,
        message: isBdmApplication
          ? 'BDM application received and confirmation email dispatched successfully.'
          : 'Inquiry received and notification email dispatched successfully.'
      });
    } catch (error: any) {
      console.error('Contact API processing error:', error);
      return res.status(500).json({
        success: false,
        emailSent: false,
        error: 'Failed to process inquiry submission',
        details: error?.message || String(error)
      });
    }
  });

  // Explicitly serve sitemap.xml, sitemap.rss, and robots.txt with correct Content-Type headers
  app.get('/sitemap.xml', (req, res) => {
    const pathsToTry = [
      path.join(process.cwd(), 'dist', 'sitemap.xml'),
      path.join(process.cwd(), 'public', 'sitemap.xml')
    ];
    let served = false;
    for (const p of pathsToTry) {
      if (fs.existsSync(p)) {
        res.setHeader('Content-Type', 'application/xml');
        res.sendFile(p);
        served = true;
        break;
      }
    }
    if (!served) {
      res.status(404).send('Sitemap XML file not found. Recompile the build to generate.');
    }
  });

  app.get('/sitemap.rss', (req, res) => {
    const pathsToTry = [
      path.join(process.cwd(), 'dist', 'sitemap.rss'),
      path.join(process.cwd(), 'public', 'sitemap.rss')
    ];
    let served = false;
    for (const p of pathsToTry) {
      if (fs.existsSync(p)) {
        res.setHeader('Content-Type', 'application/rss+xml');
        res.sendFile(p);
        served = true;
        break;
      }
    }
    if (!served) {
      res.status(404).send('Sitemap RSS file not found. Recompile the build to generate.');
    }
  });

  app.get('/robots.txt', (req, res) => {
    const pathsToTry = [
      path.join(process.cwd(), 'dist', 'robots.txt'),
      path.join(process.cwd(), 'public', 'robots.txt')
    ];
    let served = false;
    for (const p of pathsToTry) {
      if (fs.existsSync(p)) {
        res.setHeader('Content-Type', 'text/plain');
        res.sendFile(p);
        served = true;
        break;
      }
    }
    if (!served) {
      res.status(404).send('Robots.txt file not found.');
    }
  });

  // Unknown API URLs must not return a successful HTML application shell.
  app.use('/api', (_req, res) => res.status(404).json({ error: 'API route not found.' }));

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');

    // Serve pre-rendered sub-route index.html or flat .html files directly without trailing-slash redirects
    app.use((req, res, next) => {
      if (req.method === 'GET' || req.method === 'HEAD') {
        // Exclude root and static assets (which typically have file extensions)
        if (req.path !== '/' && !path.extname(req.path)) {
          const flatHtmlPath = path.join(distPath, `${req.path}.html`);
          if (fs.existsSync(flatHtmlPath)) {
            return res.sendFile(flatHtmlPath);
          }
          const preRenderedHtmlPath = path.join(distPath, req.path, 'index.html');
          if (fs.existsSync(preRenderedHtmlPath)) {
            return res.sendFile(preRenderedHtmlPath);
          }
        }
      }
      next();
    });

    app.use(express.static(distPath, { redirect: false, extensions: ['html'] }));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    if (production) return;
    try {
      const ai = getGoogleGenAI();
      preloadStaticDocuments(ai).then((chunks) => {
        console.log(`Successfully preloaded static documents on startup. Total chunks: ${chunks}`);
      }).catch((err) => {
        console.warn('Could not preload static files on startup:', err);
      });
    } catch (e: any) {
      console.warn('Preloading deferred until first user request (API Key not available on startup):', e.message || e);
    }
  });
}

startServer();
