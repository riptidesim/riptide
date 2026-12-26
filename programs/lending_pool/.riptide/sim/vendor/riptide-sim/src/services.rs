// Adapted from Trident (MIT) — https://github.com/Ackee-Blockchain/trident

use crate::World;

/// Project-local services ticked between guided simulation flows.
pub trait Service {
    fn tick(&mut self, world: &mut World);

    /// What a check after this service names it by: its type's name.
    fn name(&self) -> &'static str {
        let path = std::any::type_name::<Self>();
        let base = path.split('<').next().unwrap_or(path);
        base.rsplit("::").next().unwrap_or(base)
    }
}
