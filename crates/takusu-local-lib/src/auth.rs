use sha2::{Digest, Sha256};
use takusu_types::{TokenClaims, jwt};

use crate::token_cache::{TokenCache, TokenState};

pub fn hash_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    let result = hasher.finalize();
    jwt::hex(&result)
}

pub async fn verify_token_with_cache(
    token: &str,
    storage: &dyn takusu_contracts::Storage,
    token_cache: &TokenCache,
) -> Result<Option<TokenClaims>, takusu_contracts::StorageError> {
    match token_cache.get(token) {
        Some(TokenState::Valid(claims)) => return Ok(Some(claims)),
        Some(TokenState::Invalid) => return Ok(None),
        None => {}
    }

    let claims = storage.verify_token(token).await?;

    if let Some(ref claims) = claims {
        token_cache.put(token, TokenState::Valid(claims.clone()));
    } else {
        token_cache.put(token, TokenState::Invalid);
    }

    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    // hash_token should be deterministic and 64 hex chars (SHA-256).
    #[test]
    fn hash_token_is_deterministic_64_hex() {
        let h1 = hash_token("tsk_abc");
        let h2 = hash_token("tsk_abc");
        assert_eq!(h1, h2);
        assert_eq!(h1.len(), 64);
        assert!(h1.chars().all(|c| c.is_ascii_hexdigit()));
    }

    #[test]
    fn hash_token_different_inputs_differ() {
        assert_ne!(hash_token("a"), hash_token("b"));
        // Empty string still hashes (no panic).
        assert_eq!(hash_token("").len(), 64);
    }

    #[cfg(feature = "sqlite")]
    #[tokio::test]
    async fn cached_token_is_rechecked_after_invalidation() {
        use crate::{config::LocalConfig, storage_sqlite::SqliteStorage};
        use takusu_contracts::Storage;

        let storage = SqliteStorage::init(&LocalConfig {
            db: "sqlite::memory:".into(),
            jwt_secret: "test-token-cache-secret".into(),
            ..Default::default()
        })
        .await
        .unwrap();
        let issued = storage.create_token(Some("test")).await.unwrap();
        let cache = TokenCache::with_default_ttl();
        let before = verify_token_with_cache(&issued.token, &storage, &cache)
            .await
            .unwrap()
            .expect("the issued token is valid");

        // A backend revocation can happen independently of this process.
        storage.revoke_token(issued.id).await.unwrap();
        let cached = verify_token_with_cache(&issued.token, &storage, &cache)
            .await
            .unwrap()
            .expect("the token is still cached until invalidation");
        assert_eq!(cached.jti, before.jti);

        cache.invalidate();
        assert!(
            verify_token_with_cache(&issued.token, &storage, &cache)
                .await
                .unwrap()
                .is_none()
        );
        assert!(matches!(
            cache.get(&issued.token),
            Some(TokenState::Invalid)
        ));
    }
}
