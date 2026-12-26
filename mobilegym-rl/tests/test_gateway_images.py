"""Exercise gateway trace replay without downloading a model or running vLLM."""

import base64
from io import BytesIO
from types import SimpleNamespace

import pytest
import torch
from PIL import Image
from rllm_model_gateway.models import TraceRecord
from tokenizers import Tokenizer, models
from transformers import Qwen2TokenizerFast, Qwen2VLImageProcessorFast, Qwen3VLConfig, Qwen3VLForConditionalGeneration, Qwen3VLProcessor, Qwen3VLVideoProcessor
from verl.models.transformers.qwen3_vl import qwen3_vl_base_forward
from verl.utils.model import extract_multi_modal_inputs

from rllm.agents.agent import Episode, Trajectory
from rllm.experimental.engine.trace_converter import trace_record_to_step
from rllm.experimental.verl.transform import transform_episodes_to_dataproto


@pytest.fixture
def rollout():
    vocab = ["<pad>", "<|image_pad|>", "<|video_pad|>", "<|vision_start|>", "<|vision_end|>", "task", "click"]
    tokenizer = Qwen2TokenizerFast(
        tokenizer_object=Tokenizer(models.WordLevel({s: i for i, s in enumerate(vocab)}, unk_token="<pad>")),
        pad_token="<pad>",
        additional_special_tokens=vocab[1:5],
    )
    processor = Qwen3VLProcessor(
        image_processor=Qwen2VLImageProcessorFast(patch_size=16, merge_size=2, temporal_patch_size=2, size={"shortest_edge": 4096, "longest_edge": 65536}),
        video_processor=Qwen3VLVideoProcessor(),
        tokenizer=tokenizer,
    )
    return SimpleNamespace(tokenizer=tokenizer, processor=processor)


def image_part(image):
    buf = BytesIO()
    image.save(buf, format="PNG")
    return {"type": "image_url", "image_url": {"url": "data:image/png;base64," + base64.b64encode(buf.getvalue()).decode()}}


def gateway_step(prompt, *parts):
    trace = TraceRecord(
        trace_id="step",
        session_id="session",
        messages=[{"role": "user", "content": [*parts, {"type": "text", "text": "task"}]}],
        prompt_token_ids=prompt,
        response_message={"role": "assistant", "content": "click"},
        completion_token_ids=[6],
        logprobs=[-0.25],
        finish_reason="stop",
    )
    return trace_record_to_step(trace)


def batch(rollout, *steps, max_prompt_length=16):
    episode = Episode(trajectories=[Trajectory(steps=list(steps))])
    return transform_episodes_to_dataproto([episode], rollout, max_prompt_length, 1)


def test_gateway_batch_preserves_screenshots_and_captured_tokens(rollout):
    images = [Image.new("RGB", (64, 64), "red"), Image.new("RGB", (96, 64), "blue")]
    prompt = [3] + [1] * 4 + [4, 3] + [1] * 6 + [4, 5]
    step = gateway_step(prompt, *map(image_part, images))
    result = batch(rollout, gateway_step([5]), step)
    text, visual = result.non_tensor_batch["multi_modal_inputs"]
    assert text == {}
    reference = rollout.processor.image_processor(images=images, return_tensors="pt")
    torch.testing.assert_close(visual["pixel_values"], reference["pixel_values"])
    assert visual["image_grid_thw"].tolist() == [[1, 4, 4], [1, 4, 6]]
    assert visual["images_seqlens"].tolist() == [16, 24]
    assert result.batch["input_ids"][1].tolist() == [0, *prompt, 6]
    assert result.batch["rollout_log_probs"].tolist() == [[-0.25], [-0.25]]
    assert result.batch["position_ids"][1, :, 2:6].tolist() == [[1, 2, 3, 4], [1, 1, 1, 1], [1, 1, 2, 2], [1, 2, 1, 2]]


def test_gateway_rejects_misaligned_images(rollout):
    small = image_part(Image.new("RGB", (64, 64)))
    large = image_part(Image.new("RGB", (96, 64)))
    prompt = [3] + [1] * 4 + [4, 3] + [1] * 6 + [4, 5]
    with pytest.raises(ValueError, match="image"):
        batch(rollout, gateway_step(prompt, large, small))  # same total token count, different spans
    with pytest.raises(ValueError, match="image"):
        batch(rollout, gateway_step(prompt, small, large), max_prompt_length=len(prompt) - 1)
    with pytest.raises(ValueError, match="image"):
        batch(rollout, gateway_step(prompt))


def test_gateway_rejects_non_replayable_screenshots(rollout):
    prompt = [3] + [1] * 4 + [4, 5]
    with pytest.raises(ValueError, match="inline image"):
        batch(rollout, gateway_step(prompt, {"type": "image_url", "image_url": {"url": "https://example.invalid/a.png"}}))
    with pytest.raises(ValueError, match="invalid inline image"):
        batch(rollout, gateway_step(prompt, {"type": "image_url", "image_url": {"url": "data:image/png;base64,broken"}}))
    rollout.processor = None
    with pytest.raises(ValueError, match="processor"):
        batch(rollout, gateway_step(prompt, image_part(Image.new("RGB", (64, 64)))))
    assert "multi_modal_inputs" not in batch(rollout, gateway_step([5])).non_tensor_batch


def test_screenshot_changes_response_probability_and_trains_vision(rollout):
    # Tiny random model, identical prompt and response tokens, no model downloads.
    config = Qwen3VLConfig(
        vision_config=dict(depth=2, hidden_size=32, intermediate_size=64, num_heads=4, patch_size=16, out_hidden_size=32, num_position_embeddings=64, deepstack_visual_indexes=[0]),
        text_config=dict(
            hidden_size=32,
            intermediate_size=64,
            vocab_size=32,
            num_hidden_layers=2,
            num_attention_heads=4,
            num_key_value_heads=2,
            head_dim=8,
            rope_scaling={"rope_type": "default", "mrope_section": [2, 1, 1]},
        ),
        image_token_id=1,
        video_token_id=2,
        vision_start_token_id=3,
        vision_end_token_id=4,
        attn_implementation="eager",
    )
    with torch.random.fork_rng(devices=[]):
        torch.random.default_generator.manual_seed(514)
        model = Qwen3VLForConditionalGeneration(config).eval()
    prompt = [3] + [1] * 6 + [4, 5]
    steps = [gateway_step(prompt, image_part(Image.new("RGB", (96, 64), color))) for color in ("red", "blue")]
    result = batch(rollout, *steps, max_prompt_length=len(prompt))
    inputs = result.batch
    visual = extract_multi_modal_inputs(result.to_tensordict()["multi_modal_inputs"])
    hidden = qwen3_vl_base_forward(
        model.model,
        inputs["input_ids"],
        attention_mask=inputs["attention_mask"],
        position_ids=inputs["position_ids"].transpose(0, 1),
        **visual,
    )[0]
    log_probs = model.lm_head(hidden[:, -2]).log_softmax(-1)[:, 6]
    assert not torch.isclose(log_probs[0], log_probs[1])
    (-log_probs[0]).backward()
    assert any(p.grad is not None and p.grad.abs().sum() > 0 for p in model.model.visual.parameters())
