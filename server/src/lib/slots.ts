import { and, gte, lt, ne, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { bookings, user } from "../db/schema.js";

// Standard PawCraft grooming shop hours (Philippine Time, UTC+8): 9:00 AM – 5:00 PM
const SLOT_HOURS = [9, 10, 11, 12, 13, 14, 15, 16, 17] as const;

export interface TimeSlot {
  time: string; // e.g. "09:00"
  label: string; // e.g. "9:00 AM"
  scheduledAt: string; // ISO string with +08:00 offset
  available: boolean;
}

function formatHourLabel(hour: number): string {
  const period = hour >= 12 ? "PM" : "AM";
  const hour12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${hour12}:00 ${period}`;
}

/**
 * Computes available 1-hour grooming slots for a given date (YYYY-MM-DD, Asia/Manila +08:00).
 * Reused by both GET /api/bookings/slots and the Milestone 5 Gemini AI chatbot!
 */
export async function getAvailableSlots(
  dateStr: string,
  groomerId?: string | null,
): Promise<TimeSlot[]> {
  const dayStart = new Date(`${dateStr}T00:00:00+08:00`);
  const nextDayStart = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

  // Count how many groomers exist (used when customer picks "Any available")
  const allGroomers = await db.query.user.findMany({
    where: eq(user.role, "groomer"),
    columns: { id: true },
  });
  const totalCapacity = Math.max(allGroomers.length, 1);

  // Fetch all active (non-cancelled) bookings for that day
  const dayBookings = await db.query.bookings.findMany({
    where: and(
      gte(bookings.scheduledAt, dayStart),
      lt(bookings.scheduledAt, nextDayStart),
      ne(bookings.status, "cancelled"),
    ),
    columns: {
      scheduledAt: true,
      durationMinutes: true,
      groomerId: true,
    },
  });

  const now = new Date();

  return SLOT_HOURS.map((hour) => {
    const paddedHour = String(hour).padStart(2, "0");
    const scheduledAtIso = `${dateStr}T${paddedHour}:00:00+08:00`;
    const slotStart = new Date(scheduledAtIso).getTime();
    const slotEnd = slotStart + 60 * 60 * 1000;

    // Past slots cannot be booked
    if (slotStart <= now.getTime()) {
      return {
        time: `${paddedHour}:00`,
        label: formatHourLabel(hour),
        scheduledAt: scheduledAtIso,
        available: false,
      };
    }

    // Find bookings whose time window overlaps this 1-hour slot
    const overlapping = dayBookings.filter((b) => {
      const bStart = new Date(b.scheduledAt).getTime();
      const bEnd = bStart + b.durationMinutes * 60 * 1000;
      return bStart < slotEnd && bEnd > slotStart;
    });

    const isTaken = groomerId
      ? overlapping.some((b) => b.groomerId === groomerId)
      : overlapping.length >= totalCapacity;

    return {
      time: `${paddedHour}:00`,
      label: formatHourLabel(hour),
      scheduledAt: scheduledAtIso,
      available: !isTaken,
    };
  });
}
