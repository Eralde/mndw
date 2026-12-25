# Signature vectors

`expected.json` lists every vector: the signature file, the message, the configured public keys, the revoked key ids,
the expected result, and for a rejection the reason a verifier gives. The rules are in `../../api.md`
("Signature"). A verifier test reads this list and runs each row; one defect per vector.

`test.sec` and `other.sec` are secret keys published on purpose. Key ids: `test.pub` is `7af2c35dafbd16ba`,
`other.pub` is `1edfc8533db5c487`. Never configure either key on a device or in compiled defaults.

## Files

| File | What it is |
| --- | --- |
| `test.pub`, `test.sec`, `other.pub`, `other.sec` | Key pairs made with `usign -G`. Not encrypted. |
| `message.txt` | The signed bytes (one line with a final `\n`). |
| `valid.sig`, `other-key.sig` | Made with `usign -S`: `valid.sig` by `test.sec`, `other-key.sig` by `other.sec`. |
| the other `.sig` files, `message-*.txt`, `bad-public-key.pub` | Derived from the files above by changing one thing. `usign` did not write them. |
| `raw-binary.sig` | The 74-byte payload from `valid.sig`, without the required text framing. |

## What each defect is

- `other-comment.sig`: another comment text after `untrusted comment: `. Accepted.
- `broken-comment.sig`: the first line lacks the colon of `untrusted comment: `. Rejected (usign accepts it).
- `no-comment.sig`: the base64 line alone. Rejected.
- `bad-base64.sig`: one character outside the base64 alphabet. Rejected.
- `short.sig`, `long.sig`: payload of 73 and 75 bytes instead of 74. Rejected.
- `raw-binary.sig`: the 74-byte payload without an `untrusted comment:` line. Rejected.
- `wrong-algorithm.sig`: payload bytes 0..1 are `Dd`, not `Ed`. The 64 signature bytes are intact. Rejected.
- `wrong-key-id.sig`: payload bytes 2..9 changed (one bit), signature intact. Rejected as an unknown key id. `usign -V -p`
  accepts it, because it does not compare the id; the repository verifier must.
- `bad-signature.sig`: one bit of the 64 signature bytes changed. The only vector that fails inside Ed25519.
- `message-no-newline.txt`, `message-crlf.txt`: the message with its last `\n` removed, or turned into `\r\n`, checked
  against `valid.sig`. Rejected: the signature covers the raw bytes.
- `bad-public-key.pub`: a public key whose payload is 41 bytes instead of 42. Rejected.
- `valid.sig` with `test.pub` revoked: rejected even though the key is configured.

## Format facts for implementers

- A signature file is `untrusted comment: <text>\n<base64>\n`. The base64 decodes to 74 bytes: `Ed` (2 bytes), the key id
  (8 bytes), the Ed25519 signature (64 bytes).
- A public key file has the same two lines. The payload is 42 bytes: `Ed`, the key id (8 bytes), the raw 32-byte key.
  The key id is random bytes written by `usign -G`; it is not computed from the key, so a verifier takes it from the
  file.
- A secret key file is 104 bytes, KDF rounds 0 (not encrypted). Signing with Node (`crypto.sign(null, message, key)`)
  and the 32-byte seed at bytes 40..71 of `test.sec` gives exactly the 64 signature bytes of `valid.sig`.

## Commands

Run from this directory. `usign` is `/home/eralde/.local/bin/usign`.

```bash
usign -G -p test.pub -s test.sec -c 'mndw repository contract test key'
usign -G -p other.pub -s other.sec -c 'mndw repository contract second test key'
usign -S -m message.txt -s test.sec -x valid.sig
usign -S -m message.txt -s other.sec -x other-key.sig
usign -F -p test.pub                                        # 7af2c35dafbd16ba
usign -F -p other.pub                                       # 1edfc8533db5c487
usign -V -m message.txt -p test.pub -x valid.sig            # OK
usign -V -m message.txt -p other.pub -x other-key.sig       # OK
```

The derived files were made by a short Node script: it decodes the payload of `valid.sig` (or `test.pub`), changes the
bytes named above, and writes the two lines again. Every vector was also run through `usign -V -p test.pub`; the
`usign` field of each row in `expected.json` records what it said.
