declare const CLOUD_ENV_ID: string
declare const wx: {
  requestVirtualPayment?: (options: Record<string, unknown> & { success?: (value: unknown) => void, fail?: (error: unknown) => void }) => void
}
