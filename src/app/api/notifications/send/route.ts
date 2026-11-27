import { NextRequest, NextResponse } from "next/server";
import { getAuthContext } from "@/lib/auth";
import { escapeHtml } from "@/lib/estimates";
import { prisma } from "@/lib/prisma";
import { Resend } from "resend";
import { z } from "zod";

// Sends a notification from a signed-in staff member. Recipients are limited to the sender's own
// organization (its customers and users), so the route can't be used to mail strangers.

const resend = process.env.RESEND_API_KEY
  ? new Resend(process.env.RESEND_API_KEY)
  : null;

const sendSchema = z.object({
  type: z.enum([
    "APPOINTMENT_CONFIRMATION", "APPOINTMENT_REMINDER", "APPOINTMENT_CANCELLED",
    "TECHNICIAN_EN_ROUTE", "INSPECTION_COMPLETE", "REPORT_READY",
    "INVOICE_SENT", "PAYMENT_RECEIVED", "FOLLOW_UP_NEEDED",
  ]),
  recipientType: z.enum(["customer", "technician", "internal"]),
  recipientId: z.string().optional(),
  email: z.string().email().optional(),
  subject: z.string().min(1),
  body: z.string().min(1),
  appointmentId: z.string().optional(),
  channels: z.array(z.enum(["EMAIL", "SMS", "IN_APP", "PUSH"])).default(["EMAIL"]),
});

export async function POST(req: NextRequest) {
  try {
    const ctx = await getAuthContext();
    if (!ctx) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (ctx.user.role === "CUSTOMER" || !ctx.user.isActive) {
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    const orgId = ctx.organization.id;

    const body = await req.json();
    const validated = sendSchema.parse(body);

    if (validated.email) {
      const email = validated.email.trim();
      const [customer, member] = await Promise.all([
        prisma.customer.findFirst({
          where: { organizationId: orgId, email: { equals: email, mode: "insensitive" } },
          select: { id: true },
        }),
        prisma.user.findFirst({
          where: { organizationId: orgId, email: { equals: email, mode: "insensitive" } },
          select: { id: true },
        }),
      ]);
      if (!customer && !member) {
        return NextResponse.json({ error: "Recipient is not a customer or user in your organization" }, { status: 403 });
      }
    }
    if (validated.recipientId) {
      const recipient = await prisma.user.findFirst({
        where: { id: validated.recipientId, organizationId: orgId },
        select: { id: true },
      });
      if (!recipient) {
        return NextResponse.json({ error: "Recipient is not a user in your organization" }, { status: 403 });
      }
    }

    const results: { channel: string; success: boolean; error?: string }[] = [];

    for (const channel of validated.channels) {
      if (channel === "EMAIL") {
        const toEmail = validated.email;
        if (!toEmail) {
          results.push({ channel: "EMAIL", success: false, error: "No email address" });
          continue;
        }

        if (resend) {
          const fromEmail = process.env.RESEND_FROM_EMAIL ?? "notifications@fielddetect.com";
          try {
            await resend.emails.send({
              from: fromEmail,
              to: toEmail,
              subject: validated.subject,
              html: `<div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;padding:20px">
                ${escapeHtml(validated.body).replace(/\n/g, "<br>")}
              </div>`,
            });
            results.push({ channel: "EMAIL", success: true });
          } catch (err) {
            results.push({
              channel: "EMAIL",
              success: false,
              error: err instanceof Error ? err.message : "Send failed",
            });
          }
        } else {
          console.log(`[NOTIFICATION_EMAIL] Would send to ${toEmail}: ${validated.subject}`);
          results.push({ channel: "EMAIL", success: true });
        }
      }

      if (channel === "IN_APP" && validated.recipientId) {
        await prisma.notification.create({
          data: {
            userId: validated.recipientId,
            type: validated.type,
            channel: "IN_APP",
            subject: validated.subject,
            body: validated.body,
            appointmentId: validated.appointmentId,
          },
        });
        results.push({ channel: "IN_APP", success: true });
      }

      if (channel === "SMS") {
        // SMS integration placeholder (Twilio, etc.)
        console.log(`[NOTIFICATION_SMS] SMS not configured. Would send: ${validated.subject}`);
        results.push({ channel: "SMS", success: false, error: "SMS not configured" });
      }
    }

    return NextResponse.json({ data: { results } });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return NextResponse.json({ error: "Validation error", details: error.issues }, { status: 400 });
    }
    console.error("[NOTIFICATIONS_SEND]", error);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
