// @lt/shared doesn't export ./errors yet. When it does, change this to `export * from "./app-errors"`.
export { AppError, isUuid, notFound } from "../../packages/shared/src/errors";
