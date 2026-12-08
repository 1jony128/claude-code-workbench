# Security

## Report privately

Use the repository's **Security → Report a vulnerability** option when enabled. Do not post credentials, hostnames, transcripts, or customer data in a public issue. If private reporting is unavailable, ask the maintainer for a private channel without disclosing the issue publicly.

## Trust boundaries

- Use your own API credentials and server. No maintainer credential, SSH identity, conversation, or project file ships with the app.
- SSH checks the configured OpenSSH host key and the previously recorded bridge identity. The authenticated worker binds to loopback and runs under a user-owned account. Do not expose it directly on the network.
- The SSH provider credential is read on the server. It is not passed to the desktop or included in the SSH command. Never use your personal subscription as a shared API.
- Only grant workspace paths you intend the model to access. In Full access, local commands can access files and networks with your OS permissions. Third-party plugins and connectors have their own permissions and policies. Neither feature is a malware sandbox.
- Native dictation uses local model files and does not send microphone audio to the model provider.
- The public desktop app has its own profile. Do not copy private transcripts, private SSH configuration or credential files into this repository.
- Prefer builds from official releases and verify the checksum and, where available, the platform's signature. A checksum verifies file integrity, not the identity of the publisher.
