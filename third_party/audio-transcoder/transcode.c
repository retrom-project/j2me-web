#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/channel_layout.h>
#include <libavutil/log.h>
#include <libavutil/mathematics.h>
#include <libswresample/swresample.h>

#define MAX_INPUT_BYTES (32 * 1024 * 1024)
#define MAX_OUTPUT_BYTES (64 * 1024 * 1024)
#define WAV_HEADER_BYTES 44

typedef struct {
    const uint8_t *data;
    int64_t size;
    int64_t position;
} InputBuffer;

typedef struct {
    uint8_t *data;
    int size;
    int capacity;
    int channels;
    int sample_rate;
} OutputBuffer;

static int input_read(void *opaque, uint8_t *target, int target_size) {
    InputBuffer *input = (InputBuffer *) opaque;
    int64_t remaining = input->size - input->position;
    if (remaining <= 0) return AVERROR_EOF;
    if (target_size > remaining) target_size = (int) remaining;
    memcpy(target, input->data + input->position, (size_t) target_size);
    input->position += target_size;
    return target_size;
}

static int64_t input_seek(void *opaque, int64_t offset, int whence) {
    InputBuffer *input = (InputBuffer *) opaque;
    if (whence == AVSEEK_SIZE) return input->size;
    int64_t base = 0;
    switch (whence & ~AVSEEK_FORCE) {
        case SEEK_SET: base = 0; break;
        case SEEK_CUR: base = input->position; break;
        case SEEK_END: base = input->size; break;
        default: return AVERROR(EINVAL);
    }
    if (offset < -base || offset > input->size - base) return AVERROR(EINVAL);
    input->position = base + offset;
    return input->position;
}

static int output_reserve(OutputBuffer *output, int additional) {
    if (!output || additional < 0 || output->size > MAX_OUTPUT_BYTES - additional) return 0;
    int required = output->size + additional;
    if (required <= output->capacity) return 1;
    int capacity = output->capacity > 0 ? output->capacity : 64 * 1024;
    while (capacity < required && capacity <= MAX_OUTPUT_BYTES / 2) capacity *= 2;
    if (capacity < required) capacity = required;
    uint8_t *data = (uint8_t *) realloc(output->data, (size_t) capacity);
    if (!data) return 0;
    output->data = data;
    output->capacity = capacity;
    return 1;
}

static void write_u16(uint8_t *target, uint16_t value) {
    target[0] = (uint8_t) value;
    target[1] = (uint8_t) (value >> 8);
}

static void write_u32(uint8_t *target, uint32_t value) {
    target[0] = (uint8_t) value;
    target[1] = (uint8_t) (value >> 8);
    target[2] = (uint8_t) (value >> 16);
    target[3] = (uint8_t) (value >> 24);
}

static void output_write_header(OutputBuffer *output) {
    uint8_t *header = output->data;
    uint32_t data_size = (uint32_t) (output->size - WAV_HEADER_BYTES);
    uint16_t block_align = (uint16_t) (output->channels * 2);
    memcpy(header, "RIFF", 4);
    write_u32(header + 4, data_size + 36);
    memcpy(header + 8, "WAVEfmt ", 8);
    write_u32(header + 16, 16);
    write_u16(header + 20, 1);
    write_u16(header + 22, (uint16_t) output->channels);
    write_u32(header + 24, (uint32_t) output->sample_rate);
    write_u32(header + 28, (uint32_t) (output->sample_rate * block_align));
    write_u16(header + 32, block_align);
    write_u16(header + 34, 16);
    memcpy(header + 36, "data", 4);
    write_u32(header + 40, data_size);
}

typedef struct {
    SwrContext *swr;
    int input_rate;
    int input_format;
    AVChannelLayout input_layout;
    int has_input_layout;
} ResamplerState;

static void resampler_state_free(ResamplerState *state) {
    if (!state) return;
    swr_free(&state->swr);
    if (state->has_input_layout) {
        av_channel_layout_uninit(&state->input_layout);
        state->has_input_layout = 0;
    }
    state->input_rate = 0;
    state->input_format = AV_SAMPLE_FMT_NONE;
}

static int flush_resampler(OutputBuffer *output, ResamplerState *state) {
    if (!state || !state->swr || output->channels <= 0 || output->sample_rate <= 0) return 1;
    int in_rate = state->input_rate > 0 ? state->input_rate : output->sample_rate;
    int64_t frame_bytes = (int64_t) output->channels * 2;
    for (;;) {
        int64_t delay = swr_get_delay(state->swr, in_rate);
        int64_t samples = av_rescale_rnd(delay, output->sample_rate, in_rate, AV_ROUND_UP);
        if (samples < 256) samples = 256;
        if (samples > (MAX_OUTPUT_BYTES - output->size) / frame_bytes) return 0;
        int bytes = (int) (samples * frame_bytes);
        if (!output_reserve(output, bytes)) return 0;
        uint8_t *target = output->data + output->size;
        int written = swr_convert(state->swr, &target, (int) samples, NULL, 0);
        if (written < 0) return 0;
        if (written == 0) return 1;
        output->size += written * output->channels * 2;
    }
}

static int append_frame(OutputBuffer *output, ResamplerState *state,
                        const AVCodecContext *decoder, const AVFrame *frame) {
    int in_rate = frame->sample_rate > 0
        ? frame->sample_rate
        : (decoder && decoder->sample_rate > 0 ? decoder->sample_rate : 44100);
    if (in_rate <= 0 || frame->nb_samples <= 0) return 1;
    AVChannelLayout in_layout = { 0 };
    if (frame->ch_layout.nb_channels > 0) {
        if (av_channel_layout_copy(&in_layout, &frame->ch_layout) < 0) return 0;
    } else if (decoder && decoder->ch_layout.nb_channels > 0) {
        if (av_channel_layout_copy(&in_layout, &decoder->ch_layout) < 0) return 0;
    } else {
        av_channel_layout_default(&in_layout, 1);
    }

    int need_reconfig = !state->swr ||
        state->input_rate != in_rate ||
        state->input_format != frame->format ||
        !state->has_input_layout ||
        av_channel_layout_compare(&state->input_layout, &in_layout) != 0;

    if (need_reconfig) {
        if (state->swr && !flush_resampler(output, state)) {
            av_channel_layout_uninit(&in_layout);
            return 0;
        }
        resampler_state_free(state);
        int channels = output->channels > 0 ? output->channels : (in_layout.nb_channels > 1 ? 2 : 1);
        int out_rate = output->sample_rate > 0 ? output->sample_rate : (in_rate < 8000 ? 8000 : in_rate);
        AVChannelLayout output_layout;
        av_channel_layout_default(&output_layout, channels);
        if (swr_alloc_set_opts2(&state->swr, &output_layout, AV_SAMPLE_FMT_S16, out_rate,
                                &in_layout, (enum AVSampleFormat) frame->format,
                                in_rate, 0, NULL) < 0 || swr_init(state->swr) < 0) {
            av_channel_layout_uninit(&output_layout);
            av_channel_layout_uninit(&in_layout);
            return 0;
        }
        av_channel_layout_uninit(&output_layout);
        if (av_channel_layout_copy(&state->input_layout, &in_layout) < 0) {
            av_channel_layout_uninit(&in_layout);
            return 0;
        }
        state->has_input_layout = 1;
        state->input_rate = in_rate;
        state->input_format = frame->format;
        output->channels = channels;
        output->sample_rate = out_rate;
    }
    av_channel_layout_uninit(&in_layout);

    int64_t delay = swr_get_delay(state->swr, in_rate);
    int64_t samples = av_rescale_rnd(delay + frame->nb_samples, output->sample_rate,
                                     in_rate, AV_ROUND_UP);
    if (samples <= 0) return 1;
    int64_t frame_bytes = (int64_t) output->channels * 2;
    if (samples > (MAX_OUTPUT_BYTES - output->size) / frame_bytes) return 0;
    int bytes = (int) (samples * frame_bytes);
    if (!output_reserve(output, bytes)) return 0;
    uint8_t *target = output->data + output->size;
    int written = swr_convert(state->swr, &target, (int) samples,
                              (const uint8_t **) frame->extended_data, frame->nb_samples);
    if (written < 0) return 0;
    output->size += written * output->channels * 2;
    return 1;
}

/* Returns 1 on success, 0 on recoverable decode error, -1 on fatal output/memory error. */
static int receive_frames(AVCodecContext *decoder, AVFrame *frame,
                          OutputBuffer *output, ResamplerState *state) {
    for (;;) {
        int status = avcodec_receive_frame(decoder, frame);
        if (status == AVERROR(EAGAIN) || status == AVERROR_EOF) return 1;
        if (status < 0) return 0;
        int appended = append_frame(output, state, decoder, frame);
        av_frame_unref(frame);
        if (!appended) return -1;
    }
}

OutputBuffer *transcode(const uint8_t *data, int size) {
    if (!data || size <= 0 || size > MAX_INPUT_BYTES) return NULL;
    av_log_set_level(AV_LOG_QUIET);

    OutputBuffer *output = (OutputBuffer *) calloc(1, sizeof(OutputBuffer));
    AVFormatContext *format = NULL;
    AVCodecContext *decoder = NULL;
    AVIOContext *io = NULL;
    AVPacket *packet = NULL;
    AVFrame *frame = NULL;
    ResamplerState resampler = { NULL, 0, AV_SAMPLE_FMT_NONE, { 0 }, 0 };
    uint8_t *io_buffer = NULL;
    int ok = 0;

    if (!output || !output_reserve(output, WAV_HEADER_BYTES)) goto cleanup;
    output->size = WAV_HEADER_BYTES;

    InputBuffer input = { data, size, 0 };
    io_buffer = (uint8_t *) av_malloc(4096);
    format = avformat_alloc_context();
    if (!io_buffer || !format) goto cleanup;
    io = avio_alloc_context(io_buffer, 4096, 0, &input, input_read, NULL, input_seek);
    if (!io) goto cleanup;
    io_buffer = NULL;
    format->pb = io;
    format->flags |= AVFMT_FLAG_CUSTOM_IO;
    if (avformat_open_input(&format, NULL, NULL, NULL) < 0) goto cleanup;
    if (avformat_find_stream_info(format, NULL) < 0) goto cleanup;

    int stream_index = av_find_best_stream(format, AVMEDIA_TYPE_AUDIO, -1, -1, NULL, 0);
    if (stream_index < 0) goto cleanup;
    AVCodecParameters *parameters = format->streams[stream_index]->codecpar;
    const AVCodec *codec = avcodec_find_decoder(parameters->codec_id);
    if (!codec) goto cleanup;
    decoder = avcodec_alloc_context3(codec);
    if (!decoder || avcodec_parameters_to_context(decoder, parameters) < 0 ||
        avcodec_open2(decoder, codec, NULL) < 0) goto cleanup;

    packet = av_packet_alloc();
    frame = av_frame_alloc();
    if (!packet || !frame) goto cleanup;
    while (av_read_frame(format, packet) >= 0) {
        if (packet->stream_index == stream_index) {
            int send_status = avcodec_send_packet(decoder, packet);
            if (send_status < 0) {
                av_packet_unref(packet);
                if (output->size > WAV_HEADER_BYTES) continue;
                goto cleanup;
            }
            int recv_status = receive_frames(decoder, frame, output, &resampler);
            if (recv_status < 0) {
                av_packet_unref(packet);
                goto cleanup;
            }
            if (recv_status == 0) {
                av_packet_unref(packet);
                if (output->size > WAV_HEADER_BYTES) continue;
                goto cleanup;
            }
        }
        av_packet_unref(packet);
    }
    if (avcodec_send_packet(decoder, NULL) >= 0) {
        if (receive_frames(decoder, frame, output, &resampler) < 0) goto cleanup;
    }
    if (!flush_resampler(output, &resampler)) goto cleanup;
    if (output->size <= WAV_HEADER_BYTES || !output->channels || !output->sample_rate) goto cleanup;
    output_write_header(output);
    ok = 1;

cleanup:
    resampler_state_free(&resampler);
    av_frame_free(&frame);
    av_packet_free(&packet);
    avcodec_free_context(&decoder);
    avformat_close_input(&format);
    if (io) {
        av_freep(&io->buffer);
        avio_context_free(&io);
    }
    av_free(io_buffer);
    if (!ok && output) {
        free(output->data);
        free(output);
        output = NULL;
    }
    return output;
}

uint8_t *ob_get_data(OutputBuffer *output) {
    return output ? output->data : NULL;
}

int ob_get_size(OutputBuffer *output) {
    return output ? output->size : 0;
}

void ob_free(OutputBuffer *output) {
    if (!output) return;
    free(output->data);
    free(output);
}
