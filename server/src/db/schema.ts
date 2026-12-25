import {
  integer,
  real,
  pgTable,
  varchar,
  pgEnum,
  boolean,
  text,
  timestamp,
  index,
  uuid,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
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
export const user = pgTable("user", {
  id: text().primaryKey(),
  name: varchar({ length: 255 }).notNull(),
  email: varchar({ length: 255 }).notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  phone: text("phone"),
  // 3 Role RBAC || admin, groomer ,customer
  role: text("role").notNull().default("customer"),
  banned: boolean("banned").notNull().default(false),
  banReason: text("ban_reason"),
  banExpires: timestamp("ban_expires"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const session = pgTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    impersonatedBy: text("impersonated_by"),
  },
  (table) => [index("session_user_id_idx").on(table.userId)],
);

export const account = pgTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: timestamp("access_token_expires_at"),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [index("account_user_id_idx").on(table.userId)],
);

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

// PawCraft CRM Domain tables

export const pets = pgTable(
  "pets",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: text("owner_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    breed: text("breed").notNull(),
    size: dogSizeEnum("size").notNull(),
    ageYears: real("age_years"),
    weightKg: real("weight_kg"),
    allergies: text("allergies"),
    vaccinationStatus: vaccinationStatusEnum("vaccination_status")
      .notNull()
      .default("up_to_date"),
    vaccinationExpiryDate: timestamp("vaccination_expiry_date"),
    temperament: text("temperament"),
    groomingNotes: text("grooming_notes"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [index("pets_owner_id_idx").on(table.ownerId)],
);
export const services = pgTable("services", {
  id: uuid("id").defaultRandom().primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description").notNull(),
  // Stored in integer centavos (e.g., 65000 = ₱650.00)
  basePriceCentavos: integer("base_price_centavos").notNull(),
  durationMinutes: integer("duration_minutes").notNull(),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const bookings = pgTable(
  "bookings",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    customerId: text("customer_id")
      .notNull()
      .references(() => user.id, {
        onDelete: "cascade",
      }),
    petId: uuid("pet_id")
      .notNull()
      .references(() => pets.id, { onDelete: "cascade" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "restrict" }),
    groomerId: text("groomer_id").references(() => user.id, {
      onDelete: "set null",
    }),
    scheduledAt: timestamp("scheduled_at", { withTimezone: true }).notNull(),
    durationMinutes: integer("duration_minutes").notNull(),
    totalPriceCentavos: integer("total_price_centavos").notNull(),
    status: bookingStatusEnum("status").notNull().default("pending"),
    customerNotes: text("customer_notes"),
    groomerRemarks: text("groomer_remarks"),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (table) => [
    index("bookings_customer_id_idx").on(table.customerId),
    index("bookings_groomer_id_idx").on(table.groomerId),
    index("bookings_scheduled_at_idx").on(table.scheduledAt),
  ],
);

export const userRelations = relations(user, ({ many }) => ({
  pets: many(pets),
  customerBookings: many(bookings, { relationName: "customerBookings" }),
  groomerBookings: many(bookings, { relationName: "groomerBookings" }),
}));

export const petRelations = relations(pets, ({ one, many }) => ({
  owner: one(user, {
    fields: [pets.ownerId],
    references: [user.id],
  }),
  bookings: many(bookings),
}));
export const servicesRelations = relations(services, ({ many }) => ({
  bookings: many(bookings),
}));

export const bookingRelations = relations(bookings, ({ one }) => ({
  customer: one(user, {
    fields: [bookings.customerId],
    references: [user.id],
    relationName: "customerBookings",
  }),
  groomer: one(user, {
    fields: [bookings.groomerId],
    references: [user.id],
    relationName: "groomerBookings",
  }),
  pet: one(pets, {
    fields: [bookings.petId],
    references: [pets.id],
  }),
  service: one(services, {
    fields: [bookings.serviceId],
    references: [services.id],
  }),
}));
