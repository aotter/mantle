export const userPropertyName = /^[a-z][a-zA-Z0-9_]{0,62}$/;
const reserved = " id email emailVerified name image createdAt updatedAt role banned banReason banExpires ";
export const validUserFieldName = (field: string): boolean =>
  userPropertyName.test(field) && !reserved.includes(" " + field + " ") && !field.startsWith("mantle");

/** Normalized field definitions shared by the compiler and caller boundary. */
type Scalar = {
  readonly type: "string" | "number" | "boolean";
  readonly integer?: true;
};
export type UserField =
  | (Scalar & {
      readonly multiple: boolean;
      readonly enum?: readonly (string | number)[];
    })
  | {
      readonly type: "record";
      readonly multiple: true;
      readonly properties: Readonly<Record<string, Scalar>>;
      readonly integer?: never;
      readonly enum?: never;
    };
