use std::path::Path;
use timescope::{demo, engine::Engine, project::Project};

/// Each integration test retains its own profile directory and real bundled demo.
pub(crate) fn demo_engine(profile: &Path) -> Engine {
    Engine::new(Project::new(demo::dataset()), profile.into()).unwrap()
}
