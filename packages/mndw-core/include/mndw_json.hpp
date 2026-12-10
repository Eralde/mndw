#ifndef MNDW_JSON_HPP
#define MNDW_JSON_HPP

#if !defined(YYJSON_DISABLE_INCR_READER) || !YYJSON_DISABLE_INCR_READER
#error "mndw_json.hpp requires YYJSON_DISABLE_INCR_READER=1"
#endif
#if !defined(YYJSON_DISABLE_NON_STANDARD) || !YYJSON_DISABLE_NON_STANDARD
#error "mndw_json.hpp requires YYJSON_DISABLE_NON_STANDARD=1"
#endif
#if !defined(YYJSON_DISABLE_FAST_FP_CONV) || !YYJSON_DISABLE_FAST_FP_CONV
#error "mndw_json.hpp requires YYJSON_DISABLE_FAST_FP_CONV=1"
#endif

#include <yyjson.h>

#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <limits>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>

namespace mndw::json {

class Value {
 public:
  Value() = default;
  explicit Value(const yyjson_val *value) : value_(value) {}

  bool exists() const { return value_ != nullptr; }
  bool is_null() const { return yyjson_is_null(value_); }
  bool is_bool() const { return yyjson_is_bool(value_); }
  bool is_number() const { return yyjson_is_num(value_); }
  bool is_string() const { return yyjson_is_str(value_); }
  bool is_array() const { return yyjson_is_arr(value_); }
  bool is_object() const { return yyjson_is_obj(value_); }

  std::optional<bool> boolean() const {
    if (!is_bool()) { return std::nullopt; }
    return yyjson_get_bool(value_);
  }

  std::optional<int64_t> integer() const {
    if (yyjson_is_sint(value_)) { return yyjson_get_sint(value_); }
    if (yyjson_is_uint(value_)) {
      const uint64_t number = yyjson_get_uint(value_);
      if (number <= static_cast<uint64_t>(std::numeric_limits<int64_t>::max())) { return static_cast<int64_t>(number); }
    }
    return std::nullopt;
  }

  std::optional<int64_t> whole() const {
    if (const auto value = integer(); value.has_value()) { return value; }
    if (!yyjson_is_real(value_)) { return std::nullopt; }
    const double number = yyjson_get_real(value_);
    constexpr double int64_min = -9223372036854775808.0;
    constexpr double int64_end = 9223372036854775808.0;
    if (!std::isfinite(number) || std::trunc(number) != number || number < int64_min || number >= int64_end) {
      return std::nullopt;
    }
    return static_cast<int64_t>(number);
  }

  std::optional<double> number() const {
    if (!is_number()) { return std::nullopt; }
    return yyjson_get_num(value_);
  }

  std::optional<std::string_view> string() const {
    if (!is_string()) { return std::nullopt; }
    const char *text = yyjson_get_str(value_);
    if (text == nullptr) { return std::nullopt; }
    return std::string_view(text, yyjson_get_len(value_));
  }

  size_t size() const {
    if (is_array()) { return yyjson_arr_size(value_); }
    if (is_object()) { return yyjson_obj_size(value_); }
    return 0;
  }

  Value operator[](std::string_view key) const {
    if (!is_object()) { return {}; }
    const char *data = key.empty() ? "" : key.data();
    return Value(yyjson_obj_getn(value_, data, key.size()));
  }

  Value operator[](size_t index) const {
    if (!is_array()) { return {}; }
    return Value(yyjson_arr_get(value_, index));
  }

  template <class F>
  void each(F &&fn) const {
    static_assert(std::is_invocable_v<F &, Value> || std::is_invocable_v<F &, std::string_view, Value>,
                  "Value::each callback must accept Value or (string_view, Value)");
    auto &&callback = fn;
    if (is_array()) {
      if constexpr (std::is_invocable_v<F &, Value>) {
        yyjson_arr_iter iter = yyjson_arr_iter_with(value_);
        while (yyjson_arr_iter_has_next(&iter)) {
          callback(Value(yyjson_arr_iter_next(&iter)));
        }
      }
    } else if (is_object()) {
      if constexpr (std::is_invocable_v<F &, std::string_view, Value>) {
        yyjson_obj_iter iter = yyjson_obj_iter_with(value_);
        while (yyjson_obj_iter_has_next(&iter)) {
          yyjson_val *key = yyjson_obj_iter_next(&iter);
          const char *name = yyjson_get_str(key);
          const std::string_view name_view(name == nullptr ? "" : name, yyjson_get_len(key));
          callback(name_view, Value(yyjson_obj_iter_get_val(key)));
        }
      }
    }
  }

 private:
  const yyjson_val *value_ = nullptr;
};

class Doc {
 public:
  Doc() = default;
  Doc(const Doc &) = delete;
  Doc &operator=(const Doc &) = delete;
  Doc(Doc &&other) noexcept : doc_(other.doc_) { other.doc_ = nullptr; }
  Doc &operator=(Doc &&other) noexcept {
    if (this != &other) {
      yyjson_doc_free(doc_);
      doc_ = other.doc_;
      other.doc_ = nullptr;
    }
    return *this;
  }
  ~Doc() { yyjson_doc_free(doc_); }

  static Doc parse(std::string_view text) {
    Doc result;
    static char empty[] = "";
    char *data = text.empty() ? empty : const_cast<char *>(text.data());
    result.doc_ = yyjson_read_opts(data, text.size(), YYJSON_READ_NOFLAG, nullptr, nullptr);
    return result;
  }

  bool ok() const { return doc_ != nullptr; }
  Value root() const { return Value(doc_ == nullptr ? nullptr : yyjson_doc_get_root(doc_)); }

 private:
  yyjson_doc *doc_ = nullptr;
};

namespace detail {

struct Builder {
  explicit Builder(bool object) : doc(yyjson_mut_doc_new(nullptr)) {
    if (doc == nullptr) {
      ok = false;
      return;
    }
    root = object ? yyjson_mut_obj(doc) : yyjson_mut_arr(doc);
    if (root == nullptr) {
      ok = false;
      return;
    }
    yyjson_mut_doc_set_root(doc, root);
  }

  ~Builder() { yyjson_mut_doc_free(doc); }

  yyjson_mut_val *string(std::string_view value) {
    const char *data = value.empty() ? "" : value.data();
    return yyjson_mut_strncpy(doc, data, value.size());
  }

  yyjson_mut_val *fixed(double value, int digits) {
    if (digits < 1 || digits > 15) { return nullptr; }
    yyjson_mut_val *result = yyjson_mut_real(doc, value);
    if (result == nullptr || !yyjson_mut_set_fp_to_fixed(result, digits)) { return nullptr; }
    return result;
  }

  yyjson_mut_val *raw(std::string_view json) {
    static char empty[] = "";
    char *data = json.empty() ? empty : const_cast<char *>(json.data());
    yyjson_doc *parsed = yyjson_read_opts(data, json.size(), YYJSON_READ_NUMBER_AS_RAW, nullptr, nullptr);
    if (parsed == nullptr) { return nullptr; }
    yyjson_mut_val *copy = yyjson_val_mut_copy(doc, yyjson_doc_get_root(parsed));
    yyjson_doc_free(parsed);
    return copy;
  }

  std::string text() const {
    if (!ok || doc == nullptr) { return {}; }
    size_t length = 0;
    char *json = yyjson_mut_write(doc, YYJSON_WRITE_NOFLAG, &length);
    if (json == nullptr) {
      ok = false;
      return {};
    }
    std::string result;
    try {
      result.assign(json, length);
    } catch (...) { ok = false; }
    std::free(json);
    return result;
  }

  yyjson_mut_doc *doc = nullptr;
  yyjson_mut_val *root = nullptr;
  mutable bool ok = true;
};

inline yyjson_mut_val *make_bool(Builder &builder, bool value) { return yyjson_mut_bool(builder.doc, value); }
inline yyjson_mut_val *make_signed(Builder &builder, int64_t value) { return yyjson_mut_sint(builder.doc, value); }
inline yyjson_mut_val *make_unsigned(Builder &builder, uint64_t value) { return yyjson_mut_uint(builder.doc, value); }
inline yyjson_mut_val *make_null(Builder &builder) { return yyjson_mut_null(builder.doc); }
inline yyjson_mut_val *make_double(Builder &builder, double value, int digits) { return builder.fixed(value, digits); }

inline bool object_put(Builder &builder, std::string_view key, yyjson_mut_val *value) {
  if (!builder.ok || value == nullptr) {
    builder.ok = false;
    return false;
  }
  yyjson_mut_val *key_value = builder.string(key);
  if (key_value == nullptr) {
    builder.ok = false;
    return false;
  }
  yyjson_mut_obj_remove_keyn(builder.root, key.empty() ? "" : key.data(), key.size());
  if (!yyjson_mut_obj_add(builder.root, key_value, value)) {
    builder.ok = false;
    return false;
  }
  return true;
}

inline bool array_add(Builder &builder, yyjson_mut_val *value) {
  if (!builder.ok || value == nullptr || !yyjson_mut_arr_append(builder.root, value)) {
    builder.ok = false;
    return false;
  }
  return true;
}

}  // namespace detail

class Array;

class Object {
 public:
  Object() : state_(new(std::nothrow) detail::Builder(true)) {}
  Object(const Object &) = delete;
  Object &operator=(const Object &) = delete;
  Object(Object &&) noexcept = default;
  Object &operator=(Object &&) noexcept = default;

  Object &set(std::string_view key, std::string_view value) {
    if (state_ != nullptr) { detail::object_put(*state_, key, state_->string(value)); }
    return *this;
  }
  Object &set(std::string_view key, const char *value) {
    return set(key, std::string_view(value == nullptr ? "" : value));
  }
  Object &set(std::string_view key, bool value) {
    if (state_ != nullptr) { detail::object_put(*state_, key, detail::make_bool(*state_, value)); }
    return *this;
  }
  Object &set(std::string_view key, int64_t value) {
    if (state_ != nullptr) { detail::object_put(*state_, key, detail::make_signed(*state_, value)); }
    return *this;
  }
  Object &set(std::string_view key, uint64_t value) {
    if (state_ != nullptr) { detail::object_put(*state_, key, detail::make_unsigned(*state_, value)); }
    return *this;
  }
  template <class Integer,
            std::enable_if_t<std::is_integral_v<Integer> && !std::is_same_v<std::decay_t<Integer>, bool>, int> = 0>
  Object &set(std::string_view key, Integer value) {
    if constexpr (std::is_signed_v<Integer>) {
      return set(key, static_cast<int64_t>(value));
    } else {
      return set(key, static_cast<uint64_t>(value));
    }
  }
  Object &set(std::string_view key, std::nullptr_t) {
    if (state_ != nullptr) { detail::object_put(*state_, key, detail::make_null(*state_)); }
    return *this;
  }
  Object &set(std::string_view key, double value, int digits) {
    if (state_ != nullptr) { detail::object_put(*state_, key, detail::make_double(*state_, value, digits)); }
    return *this;
  }
  Object &set(std::string_view, double) = delete;
  Object &set(std::string_view key, Object &&value);
  Object &set(std::string_view key, Array &&value);
  Object &set_raw(std::string_view key, std::string_view json) {
    if (state_ != nullptr) { detail::object_put(*state_, key, state_->raw(json)); }
    return *this;
  }

  bool ok() const { return state_ != nullptr && state_->ok; }
  std::string text() const { return state_ == nullptr ? std::string{} : state_->text(); }

 private:
  friend class Array;
  std::unique_ptr<detail::Builder> state_;
};

class Array {
 public:
  Array() : state_(new(std::nothrow) detail::Builder(false)) {}
  Array(const Array &) = delete;
  Array &operator=(const Array &) = delete;
  Array(Array &&) noexcept = default;
  Array &operator=(Array &&) noexcept = default;

  Array &add(std::string_view value) {
    if (state_ != nullptr) { detail::array_add(*state_, state_->string(value)); }
    return *this;
  }
  Array &add(const char *value) { return add(std::string_view(value == nullptr ? "" : value)); }
  Array &add(bool value) {
    if (state_ != nullptr) { detail::array_add(*state_, detail::make_bool(*state_, value)); }
    return *this;
  }
  Array &add(int64_t value) {
    if (state_ != nullptr) { detail::array_add(*state_, detail::make_signed(*state_, value)); }
    return *this;
  }
  Array &add(uint64_t value) {
    if (state_ != nullptr) { detail::array_add(*state_, detail::make_unsigned(*state_, value)); }
    return *this;
  }
  template <class Integer,
            std::enable_if_t<std::is_integral_v<Integer> && !std::is_same_v<std::decay_t<Integer>, bool>, int> = 0>
  Array &add(Integer value) {
    if constexpr (std::is_signed_v<Integer>) {
      return add(static_cast<int64_t>(value));
    } else {
      return add(static_cast<uint64_t>(value));
    }
  }
  Array &add(std::nullptr_t) {
    if (state_ != nullptr) { detail::array_add(*state_, detail::make_null(*state_)); }
    return *this;
  }
  Array &add(double value, int digits) {
    if (state_ != nullptr) { detail::array_add(*state_, detail::make_double(*state_, value, digits)); }
    return *this;
  }
  Array &add(double) = delete;
  Array &add(Object &&value);
  Array &add(Array &&value);

  bool ok() const { return state_ != nullptr && state_->ok; }
  std::string text() const { return state_ == nullptr ? std::string{} : state_->text(); }

 private:
  friend class Object;
  std::unique_ptr<detail::Builder> state_;
};

inline Object &Object::set(std::string_view key, Object &&value) {
  if (state_ != nullptr) {
    yyjson_mut_val *copy = value.state_ == nullptr || !value.state_->ok
                               ? nullptr
                               : yyjson_mut_val_mut_copy(state_->doc, value.state_->root);
    detail::object_put(*state_, key, copy);
  }
  return *this;
}

inline Object &Object::set(std::string_view key, Array &&value) {
  if (state_ != nullptr) {
    yyjson_mut_val *copy = value.state_ == nullptr || !value.state_->ok
                               ? nullptr
                               : yyjson_mut_val_mut_copy(state_->doc, value.state_->root);
    detail::object_put(*state_, key, copy);
  }
  return *this;
}

inline Array &Array::add(Object &&value) {
  if (state_ != nullptr) {
    yyjson_mut_val *copy = value.state_ == nullptr || !value.state_->ok
                               ? nullptr
                               : yyjson_mut_val_mut_copy(state_->doc, value.state_->root);
    detail::array_add(*state_, copy);
  }
  return *this;
}

inline Array &Array::add(Array &&value) {
  if (state_ != nullptr) {
    yyjson_mut_val *copy = value.state_ == nullptr || !value.state_->ok
                               ? nullptr
                               : yyjson_mut_val_mut_copy(state_->doc, value.state_->root);
    detail::array_add(*state_, copy);
  }
  return *this;
}

}  // namespace mndw::json

#endif
