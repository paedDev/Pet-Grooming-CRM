import { dogSizeEnum } from "../db/schema.js";

export type DogSize = (typeof dogSizeEnum.enumValues)[number];

export const DOG_SIZE_MULTIPLERS: Record<DogSize, number> = {
  small: 1.0,
  medium: 1.25,
  large: 1.5,
  xl: 1.8,
};

const phpFormatter = new Intl.NumberFormat("en-PH", {
  style: "currency",
  currency: "PHP",
  minimumFractionDigits: 2,
});

export function calculatePriceCentavos(
  basePriceCentavos: number,
  size: DogSize,
): number {
  return Math.round(basePriceCentavos * DOG_SIZE_MULTIPLERS[size]);
}

export function formatPhp(centavos: number): string {
  return phpFormatter.format(centavos / 100);
}
