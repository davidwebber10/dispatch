// The account provider table (spec 2026-12-08, section 5.1), shared with the daemon. One table says
// which harness takes more than one login, its titles, and whether a thread resumes after a switch.
export {
  ACCOUNT_PROVIDERS, ACCOUNT_PROVIDER_SPECS, AGY_LINK_KEYCHAINS, accountProviderOfType, isAccountProvider,
  type AccountProvider, type AccountProviderSpec, type FolderAccountProvider,
} from '../../../core/src/providers/account-providers';
