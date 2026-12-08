type StatusCarrier<T> = { status?: T; statusCode?: T } | null | undefined;

/** HTTP status of a stored page. The crawler writes `status`; older salvage records carry `statusCode`. */
export function pageStatus<T>(page: StatusCarrier<T>): T | undefined {
  return page?.status ?? page?.statusCode;
}
