// @vitest-environment jsdom
import React, { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import fs from "node:fs";
import path from "node:path";

/**
 * When no opening hours are stored the form shows suggested hours; a hint says
 * they are not saved yet until the user changes a day. Display only: what is
 * sent (the hidden openingHours input once a day changes) is unchanged.
 */
const mocks = vi.hoisted(() => ({
  record: null as Record<string, unknown> | null,
}));

vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => key,
}));
vi.mock("@/server/auth/guard", () => ({
  requirePermission: async () => ({ orgId: "org-1", userId: "user-1", role: "OWNER" }),
}));
vi.mock("@/server/auth/permissions", () => ({ can: () => true }));
vi.mock("@/server/services/business-dna", () => ({
  getBusinessDNA: async () => mocks.record,
}));
vi.mock("@/server/services/business-dna-services", () => ({
  listBusinessDnaServices: async () => [],
}));
vi.mock("@/i18n/routing", () => ({
  Link: ({ children }: { children: ReactNode }) => <span>{children}</span>,
}));

import BusinessDnaSettingsPage from "../../src/app/[locale]/(app)/settings/business-dna/page";
import {
  BusinessDnaForm,
  type BusinessDnaInitial,
} from "../../src/app/[locale]/(app)/settings/business-dna/business-dna-form";
import { openingHoursForForm } from "../../src/lib/business-dna/opening-hours";

const messages = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "../../messages/en.json"), "utf8"),
);
const HINT = messages.businessDna.hoursNotSavedHint as string;

const SAVED_WEEK = {
  monday: { closed: false, open: "08:00", close: "16:00" },
  tuesday: { closed: false, open: "08:00", close: "16:00" },
  wednesday: { closed: false, open: "08:00", close: "16:00" },
  thursday: { closed: false, open: "08:00", close: "16:00" },
  friday: { closed: false, open: "08:00", close: "16:00" },
  saturday: { closed: true, open: "09:00", close: "17:00" },
  sunday: { closed: true, open: "09:00", close: "17:00" },
};

function savedRecord(openingHours: unknown) {
  return {
    displayName: "Acme",
    industry: null,
    description: null,
    productsServices: null,
    supportedLocales: [],
    timezone: null,
    brandTone: null,
    communicationStyle: null,
    responseInstructions: null,
    openingHours,
    cancellationPolicy: null,
    bookingPolicy: null,
    refundPolicy: null,
    paymentPolicy: null,
    otherPolicies: null,
    currency: null,
    quoteInstructions: null,
    pricingNotes: null,
    targetCustomer: null,
    keyFacts: [],
    updatedAt: new Date("2026-11-20T10:00:00Z"),
  };
}

const initial: BusinessDnaInitial = {
  displayName: "Acme",
  industry: "",
  description: "",
  productsServices: "",
  supportedLocales: [],
  timezone: "",
  brandTone: "",
  communicationStyle: "",
  responseInstructions: "",
  openingHours: openingHoursForForm(null),
  cancellationPolicy: "",
  bookingPolicy: "",
  refundPolicy: "",
  paymentPolicy: "",
  otherPolicies: "",
  currency: "",
  quoteInstructions: "",
  pricingNotes: "",
  targetCustomer: "",
  keyFacts: [],
};

/** The props the settings page hands the form, found in its element tree. */
async function pageFormProps(): Promise<{ hoursSaved?: boolean }> {
  const tree = (await BusinessDnaSettingsPage()) as ReactElement;
  const find = (node: unknown): ReactElement | null => {
    if (!node || typeof node !== "object") return null;
    const element = node as ReactElement<{ children?: unknown }>;
    if (element.type === BusinessDnaForm) return element;
    const children = element.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const form = find(tree) as ReactElement<{ hoursSaved?: boolean }> | null;
  if (!form) throw new Error("the page renders no BusinessDnaForm");
  return form.props;
}

function renderForm(hoursSaved: boolean) {
  return render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <BusinessDnaForm
        readOnly={false}
        isNew={false}
        updatedAt="2026-11-20T10:00:00.000Z"
        services={[]}
        canManageServices={false}
        initial={initial}
        hoursSaved={hoursSaved}
      />
    </NextIntlClientProvider>,
  );
}

const hiddenHours = (container: HTMLElement) =>
  container.querySelector('input[type="hidden"][name="openingHours"]');

const closedBoxes = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLInputElement>('fieldset input[type="checkbox"]')].slice(-7);

beforeEach(() => {
  mocks.record = null;
});

afterEach(() => {
  cleanup();
});

describe("Business DNA hours-not-saved hint", () => {
  it("shows the hint when no hours are saved and the hours are untouched", () => {
    const { queryByText } = renderForm(false);

    expect(queryByText(HINT)).not.toBeNull();
  });

  it("does not show the hint when hours are saved", () => {
    const { queryByText } = renderForm(true);

    expect(queryByText(HINT)).toBeNull();
  });

  it("hides the hint once a day is changed, and sends the hours", () => {
    const { container, queryByText } = renderForm(false);

    // Monday is open in the suggested week; mark it Closed.
    fireEvent.click(closedBoxes(container)[0]!);

    expect(queryByText(HINT)).toBeNull();
    expect(hiddenHours(container)).not.toBeNull();
  });

  it("sends no opening hours while the suggested hours are untouched", () => {
    const { container } = renderForm(false);

    expect(hiddenHours(container)).toBeNull();
  });

  it.each([
    ["no Business DNA yet", () => null, false],
    ["a saved week", () => savedRecord(SAVED_WEEK), true],
    ["null hours", () => savedRecord(null), false],
    ["a string", () => savedRecord("not hours"), false],
    ["a number", () => savedRecord(42), false],
    ["an array, which openingHoursForForm treats as an object", () => savedRecord([]), true],
  ])("the page passes hoursSaved for %s", async (_label, record, expected) => {
    mocks.record = record();

    expect((await pageFormProps()).hoursSaved).toBe(expected);
  });
});
