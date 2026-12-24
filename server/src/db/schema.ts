import { integer, pgTable, varchar, pgEnum } from "drizzle-orm/pg-core";

export const dogSizeEnum = pgEnum("dog_size", [
  "small",
  "medium",
  "large",
  "xl",
]);
export const vaccinationStatusEnum = pgEnum("vaccination_status", [
  "up_to_date",
  "due_soon",
  "expired",
]);
export const bookingStatusEnum = pgEnum("booking_status", [
  "pending",
  "confirmed",
  "in_progress",
  "completed",
  "cancelled",
]);
export const usersTable = pgTable("users", {
  id: integer().primaryKey().generatedAlwaysAsIdentity(),
  name: varchar({ length: 255 }).notNull(),
  age: integer().notNull(),
  email: varchar({ length: 255 }).notNull().unique(),
});
