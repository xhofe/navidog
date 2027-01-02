//! In-memory transcripts of Agent turns paused at the step limit.

use std::collections::VecDeque;
use std::sync::Mutex;

use genai::chat::{ChatMessage, ToolCall};
use navidog_core::AiConnectionPolicy;

/// Paused turns kept at once; the oldest is dropped first.
const MAX_CHECKPOINTS: usize = 8;

/// Everything needed to resume a paused turn without asking the model to plan again:
/// persisted history only keeps truncated tool output and no provider reasoning blocks.
pub(crate) struct TurnCheckpoint {
    pub(crate) conversation_id: String,
    /// The assistant message saved at the pause; another last message means the conversation moved on.
    pub(crate) last_message_id: String,
    /// Live DB session generation the pending calls were planned against; a reconnect invalidates it.
    pub(crate) session_id: Option<u64>,
    pub(crate) profile_id: String,
    pub(crate) model: String,
    pub(crate) policy: AiConnectionPolicy,
    pub(crate) system_prompt: String,
    pub(crate) chat_messages: Vec<ChatMessage>,
    /// Calls the model already requested that the limit kept from running.
    pub(crate) pending_tool_calls: Vec<ToolCall>,
}

/// Bounded store of paused turns, shared by every turn of the process.
#[derive(Default)]
pub struct TurnCheckpoints(Mutex<VecDeque<TurnCheckpoint>>);

impl TurnCheckpoints {
    pub(crate) fn put(&self, checkpoint: TurnCheckpoint) {
        let Ok(mut list) = self.0.lock() else { return };
        list.retain(|c| c.conversation_id != checkpoint.conversation_id);
        list.push_back(checkpoint);
        while list.len() > MAX_CHECKPOINTS {
            list.pop_front();
        }
    }

    pub(crate) fn take(&self, conversation_id: &str) -> Option<TurnCheckpoint> {
        let mut list = self.0.lock().ok()?;
        let at = list
            .iter()
            .position(|c| c.conversation_id == conversation_id)?;
        list.remove(at)
    }

    /// Forgets the paused turn of a deleted conversation.
    pub fn discard(&self, conversation_id: &str) {
        let _ = self.take(conversation_id);
    }
}
