/**
 * LocationType document schema — Firestore collection: location-types
 */
import { z } from "zod";
import { FirestoreId } from "./_uid.ts";
import { ActorRef, type ActorRefType, type FirestoreTimestampType, TimestampFields } from "./common.ts";

/** Product capacity constraint for a location type. */
export interface LocationTypeProductCapacity {
  uid: string;
  max: number | null;
}

/** Physical dimensions for a location type. */
export interface LocationTypeDimensions {
  width?: number;
  depth?: number;
  height?: number;
  weight_capacity?: number;
}

/** A location type document in Firestore. */
export interface LocationType {
  uid: string;
  name: string;
  product_capacities: LocationTypeProductCapacity[];
  query_by_product_capacities?: string[];
  dimensions?: LocationTypeDimensions | null;
  version: number;
  active: boolean;
  created_by: ActorRefType;
  updated_by: ActorRefType;
  created_at: FirestoreTimestampType;
  updated_at: FirestoreTimestampType;
}

/** Zod schema for LocationType. */
export const LocationTypeSchema: z.ZodType<LocationType> = z.strictObject({
  uid: FirestoreId,
  name: z.string().min(1).max(100).meta({ column: true, label: "Name" }),
  product_capacities: z.array(z.strictObject({
    uid: FirestoreId,
    max: z.int().nullable().meta({ column: true, label: "Max" }),
  })).meta({ label: "Capacity" }),
  query_by_product_capacities: z.array(z.string()).optional(),
  dimensions: z.strictObject({
    width: z.number().optional().meta({ column: true, label: "Width" }),
    depth: z.number().optional().meta({ column: true, label: "Depth" }),
    height: z.number().optional().meta({ column: true, label: "Height" }),
    weight_capacity: z.number().optional().meta({ column: true, label: "Weight Capacity" }),
  }).nullable().optional(),
  version: z.int().min(0).default(0),
  active: z.boolean().meta({ initial: true }),
  created_by: ActorRef.meta({ column: true, label: "Created By" }),
  updated_by: ActorRef.meta({ column: true, label: "Updated By" }),
  ...TimestampFields,
}).meta({
  title: "Location Type",
  collection: "location-types",
  displayDefaults: {
    columns: ["name", "dimensions.width", "dimensions.height"],
    filters: {},
    sort: { column: "name", direction: "asc" },
  },
});

/** Input type for creating a location type. */
export interface CreateLocationTypeInputType {
  name: string;
  product_capacities?: Record<string, { max: number }>;
  dimensions?: { width?: number; depth?: number; height?: number; weight_capacity?: number } | null;
}
/** Input schema for creating a location type. */
export const CreateLocationTypeInput: z.ZodType<CreateLocationTypeInputType> = z.object({
  name: z.string().min(1).max(100),
  product_capacities: z.record(z.string(), z.object({ max: z.int() })).optional(),
  dimensions: z.object({
    width: z.number().optional(),
    depth: z.number().optional(),
    height: z.number().optional(),
    weight_capacity: z.number().optional(),
  }).nullable().optional(),
});

/** Input type for updating a location type. */
export interface UpdateLocationTypeInputType {
  uid: string;
  name?: string;
  product_capacities?: Record<string, { max: number | null }>;
  dimensions?: { width?: number; depth?: number; height?: number; weight_capacity?: number } | null;
  active?: boolean;
  version: number;
}
/** Input schema for updating a location type. */
export const UpdateLocationTypeInput: z.ZodType<UpdateLocationTypeInputType> = z.object({
  uid: FirestoreId,
  name: z.string().min(1).max(100).optional(),
  product_capacities: z.record(z.string(), z.object({ max: z.int().nullable() })).optional(),
  dimensions: z.object({
    width: z.number().optional(),
    depth: z.number().optional(),
    height: z.number().optional(),
    weight_capacity: z.number().optional(),
  }).nullable().optional(),
  active: z.boolean().optional(),
  version: z.int().min(0),
});
