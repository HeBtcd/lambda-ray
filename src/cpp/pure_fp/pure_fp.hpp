#pragma once

// Trusted runtime foundation for the lambda-ray pure-fp-cpp gate.
// This header is intentionally tiny and dependency-free so libclang can parse it
// without depending on a host C++ standard-library configuration.
namespace purefp {

struct EmptyBoxError {};
struct IndexError {};

template<typename T>
struct Box {
  T* ptr;

  Box() : ptr(nullptr) {}
  explicit Box(const T& value) : ptr(new T(value)) {}
  Box(const Box& other) : ptr(other.ptr ? new T(*other.ptr) : nullptr) {}
  Box(Box&& other) noexcept : ptr(other.ptr) { other.ptr = nullptr; }
  ~Box() { delete ptr; }

  Box& operator=(const Box& other) {
    if (this != &other) {
      Box copy(other);
      *this = static_cast<Box&&>(copy);
    }
    return *this;
  }

  Box& operator=(Box&& other) noexcept {
    if (this != &other) {
      delete ptr;
      ptr = other.ptr;
      other.ptr = nullptr;
    }
    return *this;
  }

  bool has_value() const { return ptr != nullptr; }

  const T& get() const {
    if (!ptr) {
      throw EmptyBoxError{};
    }
    return *ptr;
  }
};

template<typename S, typename R>
struct Step {
  const bool done;
  const S state;
  const R result;
};

template<typename S, typename R>
Step<S, R> continue_step(const S& state, const R& result) {
  return Step<S, R>{false, state, result};
}

template<typename S, typename R>
Step<S, R> done_step(const S& state, const R& result) {
  return Step<S, R>{true, state, result};
}

template<typename S, typename T>
struct UnfoldStep {
  const bool stop;
  const T item;
  const S state;
};

template<typename S, typename T>
UnfoldStep<S, T> emit_step(const T& item, const S& state) {
  return UnfoldStep<S, T>{false, item, state};
}

template<typename S, typename T>
UnfoldStep<S, T> stop_step(const S& state, const T& empty_item) {
  return UnfoldStep<S, T>{true, empty_item, state};
}

template<typename T>
struct Vector {
private:
  struct Node {
    T value;
    Node* next;

    explicit Node(const T& item) : value(item), next(nullptr) {}
  };

  int count;
  Node* head;
  Node* tail;

  void clear() {
    Node* current = head;
    while (current) {
      Node* next = current->next;
      delete current;
      current = next;
    }
    count = 0;
    head = nullptr;
    tail = nullptr;
  }

  void push(const T& value) {
    Node* node = new Node(value);
    if (tail) {
      tail->next = node;
    } else {
      head = node;
    }
    tail = node;
    ++count;
  }

public:
  struct Iterator {
    const Node* current;

    explicit Iterator(const Node* node) : current(node) {}
    const T& operator*() const { return current->value; }
    Iterator& operator++() {
      current = current->next;
      return *this;
    }
    bool operator!=(const Iterator& other) const { return current != other.current; }
  };

  Vector() : count(0), head(nullptr), tail(nullptr) {}

  Vector(const Vector& other) : count(0), head(nullptr), tail(nullptr) {
    for (const T& item : other) {
      push(item);
    }
  }

  Vector(Vector&& other) noexcept : count(other.count), head(other.head), tail(other.tail) {
    other.count = 0;
    other.head = nullptr;
    other.tail = nullptr;
  }

  ~Vector() { clear(); }

  Vector& operator=(const Vector& other) {
    if (this != &other) {
      Vector copy(other);
      *this = static_cast<Vector&&>(copy);
    }
    return *this;
  }

  Vector& operator=(Vector&& other) noexcept {
    if (this != &other) {
      clear();
      count = other.count;
      head = other.head;
      tail = other.tail;
      other.count = 0;
      other.head = nullptr;
      other.tail = nullptr;
    }
    return *this;
  }

  int size() const { return count; }

  const T& at(int index) const {
    if (index < 0 || index >= count) {
      throw IndexError{};
    }
    const Node* current = head;
    for (int i = 0; i < index; ++i) {
      current = current->next;
    }
    return current->value;
  }

  Iterator begin() const { return Iterator(head); }
  Iterator end() const { return Iterator(nullptr); }

  static Vector<T> append(Vector<T> xs, const T& value) {
    xs.push(value);
    return xs;
  }
};

template<typename S, typename R, typename Stepper>
R pure_loop(const S& seed, Stepper step) {
  Box<S> state(seed);
  for (;;) {
    Step<S, R> next = step(state.get());
    if (next.done) {
      return next.result;
    }
    state = Box<S>(next.state);
  }
}

template<typename S, typename T, typename Stepper>
Vector<T> pure_unfold(const S& seed, Stepper step) {
  Vector<T> out;
  Box<S> state(seed);
  for (;;) {
    UnfoldStep<S, T> next = step(state.get());
    if (next.stop) {
      return out;
    }
    out = Vector<T>::append(static_cast<Vector<T>&&>(out), next.item);
    state = Box<S>(next.state);
  }
}

template<typename T, typename F>
auto pure_map(const Vector<T>& xs, F f) -> Vector<decltype(f(xs.at(0)))> {
  using U = decltype(f(xs.at(0)));
  Vector<U> out;
  for (const T& item : xs) {
    out = Vector<U>::append(static_cast<Vector<U>&&>(out), f(item));
  }
  return out;
}

template<typename T, typename F>
Vector<T> pure_filter(const Vector<T>& xs, F pred) {
  Vector<T> out;
  for (const T& item : xs) {
    if (pred(item)) {
      out = Vector<T>::append(static_cast<Vector<T>&&>(out), item);
    }
  }
  return out;
}

template<typename T, typename A, typename F>
A pure_fold(const Vector<T>& xs, const A& seed, F f) {
  Box<A> acc(seed);
  for (const T& item : xs) {
    acc = Box<A>(f(acc.get(), item));
  }
  return acc.get();
}

inline Vector<int> pure_range(int first, int last) {
  Vector<int> out;
  for (int x = first; x < last; ++x) {
    out = Vector<int>::append(static_cast<Vector<int>&&>(out), x);
  }
  return out;
}

}  // namespace purefp
