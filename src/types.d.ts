declare const wx: {
  requestVirtualPayment?: (options: Record<string, unknown> & { success?: (value: unknown) => void, fail?: (error: unknown) => void }) => void
}
