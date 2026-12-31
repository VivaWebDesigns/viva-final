import type { Express } from "express";
import { type Server } from "http";
import { Resend } from "resend";
import { insertContactSchema, insertInquirySchema, utmAttributionSchema } from "@shared/schema";
import { z, ZodError } from "zod";
import featureRoutes from "./features";
import { formatEmailSender } from "./lib/email-sender";
import { initSocket } from "./features/chat/socket";
import { normalizePhoneDigits, isValidUSPhone } from "@shared/phone";
import { registerCleanPublicPageRedirects } from "./public-pages";
import { registerSabMcpRoutes } from "./features/sab-mcp/routes";
import { randomUUID } from "node:crypto";
import { registerPublicScanReportRoutes } from "./public-scan-report";
import { registerPublicEmailUnsubscribeRoutes } from "./public-email-unsubscribe";

const CONTACT_NOTIFICATION_EMAIL =
  process.env.CONTACT_NOTIFICATION_EMAIL || "matt@vivawebdesigns.com";

const SMS_CONSENT_DISCLOSURE =
  "I agree to receive text messages from Viva Web Designs about my inquiry, requested services, appointments, and related updates. Message frequency varies. Message and data rates may apply. Reply STOP to opt out or HELP for help. Consent is not a condition of purchase. See our Privacy Policy.";

const scanSubmitSchema = z.object({
  business: z.string().min(1, "Business name is required"),
  address: z.string().min(1, "Business address or Google Maps link is required"),
  service: z.string().min(1, "Primary service is required"),
  city: z.string().min(1, "City or service area is required"),
  name: z.string().min(1, "Name is required"),
  email: z.string().min(1, "Email is required").email("Please enter a valid email address"),
  phone: z.string().optional(),
  message: z.string().optional(),
  smsConsent: z.literal("yes").optional(),
  honeypot: z.string().optional(),
});

const contactSubmitSchema = insertContactSchema.extend({
  business: z.string().trim().min(1, "Company name is required"),
});

function smsConsentRecord(consented: boolean, source: string) {
  if (!consented) return "SMS consent: Not granted";
  return `SMS consent: Granted via ${source} at ${new Date().toISOString()}\n${SMS_CONSENT_DISCLOSURE}`;
}

async function sendFormEmail(replyTo: string, subject: string, lines: string[]) {
  const resend = new Resend(process.env.RESEND_API_KEY);
  const options = { idempotencyKey: `form/${randomUUID()}`, signal: AbortSignal.timeout(15_000) };
  const result = await resend.emails.send({
    from: formatEmailSender(process.env.CONTACT_EMAIL_FROM || "matt@vivawebdesigns.com"),
    to: CONTACT_NOTIFICATION_EMAIL,
    replyTo,
    subject: subject.replace(/[\r\n]+/g, " "),
    text: lines.filter(Boolean).join("\n"),
  }, options);
  if (result.error || !result.data?.id) {
    throw new Error(result.error?.message || "Email provider did not confirm receipt");
  }
  return result.data.id;
}

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {
  initSocket(httpServer);

  registerSabMcpRoutes(app);
  app.use("/api", featureRoutes);

  registerCleanPublicPageRedirects(app);
  registerPublicEmailUnsubscribeRoutes(app);
  registerPublicScanReportRoutes(app);

  app.get(/^\/(?:services\.html|packages(?:\.html)?|paquetes(?:\/.*)?)$/, (_req, res) => {
    res.redirect(301, "/");
  });

  app.get(/^\/domina(?:\.html|\/.*)?$/, (req, res) => {
    const suffix = req.path === "/domina.html" ? "" : req.path.slice("/domina".length);
    res.redirect(301, `/demo${suffix}`);
  });

  app.get("/contacto", (_req, res) => {
    res.redirect(301, "/contact");
  });

  app.post("/scan-submit", async (req, res) => {
    try {
      const data = scanSubmitSchema.parse(req.body);
      if (data.honeypot) {
        return res.redirect(303, "/thanks");
      }

      const normalizedPhone = data.phone ? normalizePhoneDigits(data.phone) : "";
      if (data.phone && !isValidUSPhone(normalizedPhone)) {
        return res.status(400).send("Invalid phone number. Please enter a 10-digit US number or leave it blank.");
      }
      const smsConsented = data.smsConsent === "yes";
      if (smsConsented && !normalizedPhone) {
        return res.status(400).send("Please enter a phone number or uncheck SMS consent.");
      }

      await sendFormEmail(data.email, `New Visibility Scan Request - ${data.business}`, [
        `Business: ${data.business}`,
        `Address / Maps Link: ${data.address}`,
        `Service: ${data.service}`,
        `City / Service Area: ${data.city}`,
        `Name: ${data.name}`,
        `Email: ${data.email}`,
        normalizedPhone ? `Phone: ${normalizedPhone}` : "",
        smsConsentRecord(smsConsented, "visibility_scan"),
        data.message ? `\nNotes: ${data.message}` : "",
      ]);

      const leadEventId = randomUUID();
      res.redirect(303, `/thanks?lead_type=scan&lead_event_id=${leadEventId}`);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).send("Invalid scan request. Please go back and check the required fields.");
      } else {
        console.error("Scan form error:", error);
        res.status(502).send("We couldn’t send your message. Please go back and try again.");
      }
    }
  });

  app.post("/contact-submit", async (req, res) => {
    try {
      if (req.body.honeypot) {
        return res.redirect(303, "/contact-thanks");
      }

      if (req.body.service === "card_financing") {
        const field = (key: string) => (typeof req.body[key] === "string" ? req.body[key].trim() : "");
        const amount = Number(field("amount"));
        if (!field("firstName") || !field("lastName") || !(amount > 0)) {
          return res.status(400).send("Please enter your first name, last name, and the amount you plan to pay by card.");
        }
        req.body.name = `${field("firstName")} ${field("lastName")}`;
        req.body.message = [
          `Card offer form request\nFirst name: ${field("firstName")}\nLast name: ${field("lastName")}\nAnticipated amount: $${amount.toFixed(2)}`,
          field("message"),
        ].filter(Boolean).join("\n\n");
      }

      const website = typeof req.body.website === "string" ? req.body.website.trim() : "";
      const data = contactSubmitSchema.parse(req.body);
      const timing = typeof req.body.timing === "string" ? req.body.timing.trim() : "";
      if (website || timing) {
        data.message = [data.message, website && `Website: ${website}`, timing && `Timing: ${timing}`]
          .filter(Boolean).join("\n\n");
      }
      if (data.phone) {
        const normalized = normalizePhoneDigits(data.phone);
        if (!isValidUSPhone(normalized)) {
          return res.status(400).send("Invalid phone number. Please enter a 10-digit US number.");
        }
        data.phone = normalized;
      }
      const smsConsented = req.body.smsConsent === "yes";
      if (smsConsented && !data.phone) {
        return res.status(400).send("Please enter a phone number or uncheck SMS consent.");
      }
      const title = data.service === "card_financing" ? "New Card Offer Form Request" : "New Contact Form Submission";
      await sendFormEmail(data.email, `${title} - ${data.name}`, [
        `Name: ${data.name}`,
        `Company: ${data.business}`,
        `Email: ${data.email}`,
        data.phone ? `Phone: ${data.phone}` : "",
        data.city ? `City: ${data.city}` : "",
        data.service ? `Service: ${data.service}` : "",
        data.trade ? `Trade: ${data.trade}` : "",
        smsConsentRecord(smsConsented, "contact_form"),
        data.message ? `\nMessage: ${data.message}` : "",
      ]);

      const leadEventId = randomUUID();
      res.redirect(303, `/contact-thanks?lead_type=contact&lead_event_id=${leadEventId}`);
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).send("Invalid contact request. Please go back and check the required fields.");
      } else {
        console.error("Contact HTML form error:", error);
        res.status(502).send("We couldn’t send your message. Please go back and try again.");
      }
    }
  });

  // ── POST /api/contacts ─────────────────────────────────────────────
  app.post("/api/contacts", async (req, res) => {
    try {
      const data = insertContactSchema.parse(req.body);
      if (data.phone) {
        const normalized = normalizePhoneDigits(data.phone);
        if (!isValidUSPhone(normalized)) {
          return res.status(400).json({ message: "Invalid phone number. Please enter a 10-digit US number." });
        }
        data.phone = normalized;
      }
      const attribution = utmAttributionSchema.parse(req.body);

      if (attribution.honeypot) {
        return res.status(201).json({ id: "ok" });
      }

      const id = await sendFormEmail(data.email, `New Contact Form Submission — ${data.name}`, [
        `Name: ${data.name}`,
        `Email: ${data.email}`,
        data.business ? `Company: ${data.business}` : "",
        data.phone ? `Phone: ${data.phone}` : "",
        data.city ? `City: ${data.city}` : "",
        data.trade ? `Trade: ${data.trade}` : "",
        data.service ? `Service: ${data.service}` : "",
        data.message ? `\nMessage: ${data.message}` : "",
      ]);
      res.status(201).json({ ...data, id });
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ message: "Invalid data", errors: error.errors });
      } else {
        console.error("Contact form error:", error);
        res.status(502).json({ message: "We couldn’t send your message. Please try again." });
      }
    }
  });

  // ── POST /api/inquiries ────────────────────────────────────────────
  // Public demo inquiry form submission.
  app.post("/api/inquiries", async (req, res) => {
    try {
      const data = insertInquirySchema.parse(req.body);
      if (data.phone) {
        const normalized = normalizePhoneDigits(data.phone);
        if (!isValidUSPhone(normalized)) {
          return res.status(400).json({ message: "Invalid phone number. Please enter a 10-digit US number." });
        }
        data.phone = normalized;
      }
      const attribution = utmAttributionSchema.parse(req.body);

      if (attribution.honeypot) {
        return res.status(201).json({ id: "ok" });
      }

      const id = await sendFormEmail(data.email, `New Inquiry — ${data.name}`, [
        `Name: ${data.name}`,
        `Email: ${data.email}`,
        `Phone: ${data.phone}`,
        data.zipCode ? `Zip Code: ${data.zipCode}` : "",
        data.service ? `Service: ${data.service}` : "",
        data.message ? `\nMessage: ${data.message}` : "",
      ]);
      res.status(201).json({ ...data, city: data.zipCode, id });
    } catch (error) {
      if (error instanceof ZodError) {
        res.status(400).json({ message: "Invalid data", errors: error.errors });
      } else {
        console.error("Inquiry form error:", error);
        res.status(502).json({ message: "We couldn’t send your message. Please try again." });
      }
    }
  });

  return httpServer;
}
