# Example observations

Synthetic observation envelopes used by the tests and by
`muster-config validate-observations`. Everything here is fake: `example.com`, `example-*`
source IDs, placeholder cloud identifiers, RFC 5737 documentation addresses.

- `valid/`: accepted against `../example-schema.yaml`. Note the deliberately messy inputs the
  normalizer cleans up (trailing dot and mixed case in the FQDN, zero-padded IPv4 octets,
  dashed MAC, uppercase URL scheme) and the `null` that asserts "this field is empty".
- `invalid/`: rejected, each with several problems, to show the error messages a collector
  author receives.
