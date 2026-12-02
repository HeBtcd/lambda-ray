using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;

namespace LambdaRay.Observe;

internal static class PureFpTaming
{
    private static readonly SymbolDisplayFormat FullMetadataTypeFormat = new(
        globalNamespaceStyle: SymbolDisplayGlobalNamespaceStyle.Omitted,
        typeQualificationStyle: SymbolDisplayTypeQualificationStyle.NameAndContainingTypesAndNamespaces,
        genericsOptions: SymbolDisplayGenericsOptions.None,
        miscellaneousOptions: SymbolDisplayMiscellaneousOptions.None);

    private static readonly HashSet<string> AllowedScalarTypes = new(StringComparer.Ordinal)
    {
        "System.Boolean",
        "System.Byte",
        "System.SByte",
        "System.Int16",
        "System.UInt16",
        "System.Int32",
        "System.UInt32",
        "System.Int64",
        "System.UInt64",
        "System.IntPtr",
        "System.UIntPtr",
        "System.Single",
        "System.Double",
        "System.Decimal",
        "System.Char",
        "System.String",
        "System.DateOnly",
        "System.TimeOnly",
        "System.TimeSpan",
        "System.DateTime",
        "System.DateTimeOffset",
        "System.Guid",
        "System.Index",
        "System.Range",
        "System.Numerics.BigInteger",
    };

    private static readonly HashSet<string> AllowedImmutableGenericDefs = new(StringComparer.Ordinal)
    {
        "System.Collections.Immutable.ImmutableArray",
        "System.Collections.Immutable.ImmutableList",
        "System.Collections.Immutable.ImmutableHashSet",
        "System.Collections.Immutable.ImmutableSortedSet",
        "System.Collections.Immutable.ImmutableDictionary",
        "System.Collections.Immutable.ImmutableSortedDictionary",
        "System.Collections.Immutable.ImmutableStack",
        "System.Collections.Immutable.ImmutableQueue",
        "LambdaRay.PureFp.Option",
        "LambdaRay.PureFp.Step",
        "LambdaRay.PureFp.UnfoldStep",
    };

    private static readonly Dictionary<string, HashSet<string>> AllowedMembersByType = new(StringComparer.Ordinal)
    {
        ["System.Math"] = new(StringComparer.Ordinal)
        {
            "Abs", "Acos", "Acosh", "Asin", "Asinh", "Atan", "Atan2", "Atanh",
            "BigMul", "BitDecrement", "BitIncrement", "Cbrt", "Ceiling", "Clamp",
            "CopySign", "Cos", "Cosh", "DivRem", "Exp", "Floor", "FusedMultiplyAdd",
            "IEEERemainder", "Log", "Log2", "Log10", "Max", "Min", "Pow", "Round",
            "ScaleB", "Sign", "Sin", "SinCos", "Sqrt", "Tan", "Tanh", "Truncate",
        },
        ["System.MathF"] = new(StringComparer.Ordinal)
        {
            "Abs", "Acos", "Acosh", "Asin", "Asinh", "Atan", "Atan2", "Atanh",
            "BitDecrement", "BitIncrement", "Cbrt", "Ceiling", "Clamp", "CopySign",
            "Cos", "Cosh", "Exp", "Floor", "FusedMultiplyAdd", "IEEERemainder",
            "Log", "Log2", "Log10", "Max", "Min", "Pow", "Round", "ScaleB",
            "Sign", "Sin", "SinCos", "Sqrt", "Tan", "Tanh", "Truncate",
        },
        ["System.Numerics.BitOperations"] = new(StringComparer.Ordinal)
        {
            "IsPow2", "LeadingZeroCount", "Log2", "PopCount", "RotateLeft",
            "RotateRight", "RoundUpToPowerOf2", "TrailingZeroCount", "Crc32C",
        },
        ["System.String"] = new(StringComparer.Ordinal)
        {
            "IsNullOrEmpty", "IsNullOrWhiteSpace", "Concat", "Join", "Equals",
            "CompareOrdinal", "get_Length", "get_Chars", "Length", "Chars", "Substring",
            "StartsWith", "EndsWith", "Contains", "IndexOf", "LastIndexOf",
            "Replace", "Trim", "TrimStart", "TrimEnd", "PadLeft", "PadRight",
            "ToUpperInvariant", "ToLowerInvariant", "op_Equality", "op_Inequality",
            "Empty",
        },
        ["System.Char"] = new(StringComparer.Ordinal)
        {
            "IsDigit", "IsLetter", "IsLetterOrDigit", "IsWhiteSpace", "IsUpper",
            "IsLower", "IsPunctuation", "IsSymbol", "IsControl", "ToUpperInvariant",
            "ToLowerInvariant", "Equals", "CompareTo", "ToString",
        },
        ["System.Convert"] = new(StringComparer.Ordinal)
        {
            "ToInt32", "ToInt64", "ToUInt32", "ToUInt64", "ToDouble",
            "ToSingle", "ToByte", "ToSByte", "ToInt16", "ToUInt16",
            "ToBoolean", "ToDecimal", "ToChar",
        },
        ["System.Collections.Immutable.ImmutableArray"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableArray`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Empty", "get_Length", "Length", "get_IsEmpty", "IsEmpty",
            "get_IsDefault", "IsDefault", "get_IsDefaultOrEmpty", "IsDefaultOrEmpty",
            "get_Item", "Item", "Add", "AddRange", "Insert", "InsertRange", "Remove",
            "RemoveAt", "RemoveRange", "SetItem", "Replace", "Slice", "IndexOf",
            "LastIndexOf", "Contains", "Sort", "Clear", "op_Equality", "op_Inequality",
        },
        ["System.Collections.Immutable.ImmutableDictionary"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableDictionary`2"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Count", "Count", "get_IsEmpty", "IsEmpty", "get_Item", "Item",
            "Contains", "ContainsKey", "ContainsValue", "GetValueOrDefault",
            "Add", "SetItem", "Remove", "Clear",
        },
        ["System.Collections.Immutable.ImmutableSortedDictionary"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableSortedDictionary`2"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Count", "Count", "get_IsEmpty", "IsEmpty", "get_Item", "Item",
            "Contains", "ContainsKey", "ContainsValue", "GetValueOrDefault",
            "Add", "SetItem", "Remove", "Clear",
        },
        ["System.Collections.Immutable.ImmutableHashSet"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableHashSet`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Count", "Count", "get_IsEmpty", "IsEmpty",
            "Contains", "Add", "Remove", "Union", "Intersect", "Except",
            "SymmetricExcept", "IsSubsetOf", "IsSupersetOf", "Overlaps", "SetEquals", "Clear",
        },
        ["System.Collections.Immutable.ImmutableSortedSet"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableSortedSet`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Count", "Count", "get_IsEmpty", "IsEmpty", "get_Min", "Min",
            "get_Max", "Max", "get_Item", "Item", "Contains", "Add", "Remove", "Union",
            "Intersect", "Except", "SymmetricExcept", "IsSubsetOf", "IsSupersetOf",
            "Overlaps", "SetEquals", "Reverse", "Clear",
        },
        ["System.Collections.Immutable.ImmutableList"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableList`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_Count", "Count", "get_IsEmpty", "IsEmpty", "get_Item", "Item",
            "Add", "AddRange", "Insert", "InsertRange", "Remove", "RemoveAt",
            "RemoveRange", "SetItem", "Replace", "IndexOf", "LastIndexOf",
            "Contains", "Sort", "Reverse", "GetRange", "Clear",
        },
        ["System.Collections.Immutable.ImmutableStack"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableStack`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_IsEmpty", "IsEmpty", "Push", "Pop", "Peek", "Clear",
        },
        ["System.Collections.Immutable.ImmutableQueue"] = new(StringComparer.Ordinal)
        {
            "Create", "Empty",
        },
        ["System.Collections.Immutable.ImmutableQueue`1"] = new(StringComparer.Ordinal)
        {
            "Empty", "get_IsEmpty", "IsEmpty", "Enqueue", "Dequeue", "Peek", "Clear",
        },
        ["System.Numerics.BigInteger"] = new(StringComparer.Ordinal)
        {
            ".ctor", "get_Zero", "Zero", "get_One", "One", "get_MinusOne", "MinusOne",
            "get_IsZero", "IsZero", "get_IsOne", "IsOne", "get_IsEven", "IsEven",
            "get_IsPowerOfTwo", "IsPowerOfTwo", "get_Sign", "Sign",
            "Abs", "Add", "Subtract", "Multiply", "Divide", "Remainder", "DivRem",
            "GreatestCommonDivisor", "Min", "Max", "Clamp", "Pow", "ModPow", "Log", "Log10",
            "Negate", "Parse", "Compare", "CompareTo", "Equals",
            "op_Addition", "op_Subtraction", "op_Multiply", "op_Division", "op_Modulus",
            "op_UnaryNegation", "op_UnaryPlus", "op_Equality", "op_Inequality",
            "op_LessThan", "op_LessThanOrEqual", "op_GreaterThan", "op_GreaterThanOrEqual",
            "op_Implicit", "op_Explicit", "op_BitwiseAnd", "op_BitwiseOr", "op_ExclusiveOr",
            "op_LeftShift", "op_RightShift",
        },
        ["System.DateOnly"] = new(StringComparer.Ordinal)
        {
            ".ctor", "get_Year", "Year", "get_Month", "Month", "get_Day", "Day",
            "get_DayOfWeek", "DayOfWeek", "get_DayOfYear", "DayOfYear", "get_DayNumber", "DayNumber",
            "AddDays", "AddMonths", "AddYears", "FromDayNumber", "DaysInMonth", "IsLeapYear",
            "CompareTo", "Equals", "op_Equality", "op_Inequality", "op_LessThan",
            "op_LessThanOrEqual", "op_GreaterThan", "op_GreaterThanOrEqual",
        },
        ["System.TimeOnly"] = new(StringComparer.Ordinal)
        {
            ".ctor", "get_Hour", "Hour", "get_Minute", "Minute", "get_Second", "Second",
            "get_Millisecond", "Millisecond", "get_Ticks", "Ticks",
            "Add", "AddHours", "AddMinutes", "IsBetween", "CompareTo", "Equals",
            "op_Equality", "op_Inequality", "op_LessThan", "op_LessThanOrEqual",
            "op_GreaterThan", "op_GreaterThanOrEqual", "op_Subtraction",
        },
        ["System.TimeSpan"] = new(StringComparer.Ordinal)
        {
            ".ctor", "Zero", "get_Ticks", "Ticks", "get_TotalMilliseconds", "TotalMilliseconds",
            "get_TotalSeconds", "TotalSeconds", "get_TotalMinutes", "TotalMinutes",
            "get_TotalHours", "TotalHours", "get_TotalDays", "TotalDays",
            "FromTicks", "FromMilliseconds", "FromSeconds", "FromMinutes", "FromHours", "FromDays",
            "Add", "Subtract", "Negate", "Duration", "Multiply", "Divide", "CompareTo", "Equals",
            "op_Addition", "op_Subtraction", "op_Multiply", "op_Division", "op_UnaryNegation",
            "op_Equality", "op_Inequality", "op_LessThan", "op_LessThanOrEqual",
            "op_GreaterThan", "op_GreaterThanOrEqual",
        },
        ["System.DateTime"] = new(StringComparer.Ordinal)
        {
            ".ctor", "get_Year", "Year", "get_Month", "Month", "get_Day", "Day",
            "get_Hour", "Hour", "get_Minute", "Minute", "get_Second", "Second",
            "get_Millisecond", "Millisecond", "get_Ticks", "Ticks", "get_Kind", "Kind",
            "get_Date", "Date", "get_TimeOfDay", "TimeOfDay", "get_DayOfWeek", "DayOfWeek",
            "Add", "AddTicks", "AddMilliseconds", "AddSeconds", "AddMinutes", "AddHours",
            "AddDays", "AddMonths", "AddYears", "Subtract", "SpecifyKind", "CompareTo", "Equals",
            "op_Addition", "op_Subtraction", "op_Equality", "op_Inequality",
            "op_LessThan", "op_LessThanOrEqual", "op_GreaterThan", "op_GreaterThanOrEqual",
        },
        ["System.DateTimeOffset"] = new(StringComparer.Ordinal)
        {
            ".ctor", "get_Year", "Year", "get_Month", "Month", "get_Day", "Day",
            "get_Hour", "Hour", "get_Minute", "Minute", "get_Second", "Second",
            "get_Ticks", "Ticks", "get_Offset", "Offset", "get_UtcTicks", "UtcTicks",
            "Add", "AddTicks", "AddMilliseconds", "AddSeconds", "AddMinutes", "AddHours",
            "AddDays", "AddMonths", "AddYears", "Subtract", "ToOffset", "ToUniversalTime",
            "CompareTo", "Equals", "op_Addition", "op_Subtraction", "op_Equality",
            "op_Inequality", "op_LessThan", "op_LessThanOrEqual", "op_GreaterThan", "op_GreaterThanOrEqual",
        },
        ["System.Guid"] = new(StringComparer.Ordinal)
        {
            ".ctor", "Empty", "Parse", "Equals", "CompareTo", "op_Equality", "op_Inequality",
        },
        ["System.Index"] = new(StringComparer.Ordinal)
        {
            ".ctor", "Start", "End", "FromStart", "FromEnd", "get_Value", "Value",
            "get_IsFromEnd", "IsFromEnd", "GetOffset", "Equals", "op_Implicit",
        },
        ["System.Range"] = new(StringComparer.Ordinal)
        {
            ".ctor", "All", "StartAt", "EndAt", "get_Start", "Start", "get_End", "End",
            "GetOffsetAndLength", "Equals",
        },
        ["System.ArgumentException"] = new(StringComparer.Ordinal) { ".ctor" },
        ["System.ArgumentOutOfRangeException"] = new(StringComparer.Ordinal) { ".ctor" },
        ["System.InvalidOperationException"] = new(StringComparer.Ordinal) { ".ctor" },
        ["System.NotSupportedException"] = new(StringComparer.Ordinal) { ".ctor" },
    };

    private static readonly HashSet<string> NumericPrimitiveTypes = new(StringComparer.Ordinal)
    {
        "System.Byte", "System.SByte", "System.Int16", "System.UInt16",
        "System.Int32", "System.UInt32", "System.Int64", "System.UInt64",
        "System.IntPtr", "System.UIntPtr", "System.Single", "System.Double", "System.Decimal",
        "System.Boolean",
    };

    private static readonly HashSet<string> AllowedNumericMembers = new(StringComparer.Ordinal)
    {
        "Clamp", "Min", "Max", "Abs", "DivRem", "Sign", "CreateChecked", "CreateSaturating", "CreateTruncating",
        "IsNaN", "IsFinite", "IsInfinity", "IsPositiveInfinity", "IsNegativeInfinity",
        "IsEvenInteger", "IsOddInteger", "IsInteger", "IsNegative", "IsPositive",
        "CompareTo", "Equals", "Parse", "MinValue", "MaxValue", "Zero", "One",
        "NaN", "PositiveInfinity", "NegativeInfinity", "Epsilon",
        "op_Equality", "op_Inequality", "op_LessThan", "op_LessThanOrEqual",
        "op_GreaterThan", "op_GreaterThanOrEqual", "op_Addition", "op_Subtraction",
        "op_Multiply", "op_Division", "op_Modulus", "op_UnaryNegation", "op_UnaryPlus",
    };

    public static string MetadataTypeName(ITypeSymbol type)
    {
        var orig = type.OriginalDefinition;
        var baseName = orig.ToDisplayString(FullMetadataTypeFormat);
        if (orig is INamedTypeSymbol nt && nt.Arity > 0)
        {
            return $"{baseName}`{nt.Arity}";
        }
        return baseName;
    }

    public static bool IsPureFuncType(ITypeSymbol type)
    {
        if (type is not INamedTypeSymbol nt) return false;
        var orig = nt.OriginalDefinition;
        return orig.ContainingNamespace?.ToDisplayString() == "System" &&
               orig.Name == "Func" &&
               nt.TypeKind == TypeKind.Delegate;
    }

    public static bool IsPreludeType(ITypeSymbol type) =>
        type.OriginalDefinition.ContainingNamespace?.ToDisplayString() == "LambdaRay.PureFp";

    public static bool IsScalarOrEnumType(ITypeSymbol type)
    {
        if (type.TypeKind == TypeKind.Enum) return true;
        var metaName = MetadataTypeName(type);
        return AllowedScalarTypes.Contains(metaName);
    }

    public static bool ValidatePureType(
        ITypeSymbol type,
        Func<INamedTypeSymbol, bool> isPureDomainType,
        HashSet<ITypeSymbol> visiting,
        out string reason)
    {
        if (type.TypeKind == TypeKind.Error)
        {
            reason = "unresolved error type";
            return false;
        }
        if (type.TypeKind == TypeKind.Dynamic)
        {
            reason = "dynamic type is forbidden in pure domain";
            return false;
        }
        if (type is IPointerTypeSymbol or IFunctionPointerTypeSymbol)
        {
            reason = "pointer type is forbidden in pure domain";
            return false;
        }
        if (type is IArrayTypeSymbol)
        {
            reason = $"array type '{type.ToDisplayString()}' is mutable; use ImmutableArray<T>";
            return false;
        }
        if (type.IsRefLikeType)
        {
            reason = $"ref struct '{type.ToDisplayString()}' can alias mutable stack memory";
            return false;
        }
        if (type is ITypeParameterSymbol tp)
        {
            foreach (var c in tp.ConstraintTypes)
            {
                if (!ValidatePureType(c, isPureDomainType, visiting, out reason))
                {
                    return false;
                }
            }
            reason = "";
            return true;
        }
        if (type is not INamedTypeSymbol named)
        {
            reason = $"unsupported type '{type.ToDisplayString()}'";
            return false;
        }

        if (named.IsTupleType)
        {
            reason = $"ValueTuple '{type.ToDisplayString()}' has mutable fields; define a readonly record struct or sealed record";
            return false;
        }

        var origDef = named.OriginalDefinition;
        if (origDef.SpecialType == SpecialType.System_Nullable_T)
        {
            return ValidatePureType(named.TypeArguments[0], isPureDomainType, visiting, out reason);
        }

        var bareFullName = origDef.ToDisplayString(FullMetadataTypeFormat);
        if (bareFullName == "System.Void")
        {
            reason = "void is forbidden in pure domain";
            return false;
        }
        if (AllowedScalarTypes.Contains(bareFullName) || origDef.TypeKind == TypeKind.Enum)
        {
            reason = "";
            return true;
        }
        if (AllowedImmutableGenericDefs.Contains(bareFullName) || IsPureFuncType(origDef))
        {
            foreach (var arg in named.TypeArguments)
            {
                if (!ValidatePureType(arg, isPureDomainType, visiting, out reason))
                {
                    return false;
                }
            }
            reason = "";
            return true;
        }

        if (named.TypeKind == TypeKind.Interface)
        {
            reason = $"open interface '{type.ToDisplayString()}' allows polymorphic/impure dispatch";
            return false;
        }
        if (named.TypeKind == TypeKind.Delegate)
        {
            reason = $"delegate '{type.ToDisplayString()}' is not an allowed System.Func<...>";
            return false;
        }

        if (!isPureDomainType(origDef) && !IsPreludeType(origDef))
        {
            reason = $"type '{type.ToDisplayString()}' is not an allowed pure immutable type";
            return false;
        }

        if (origDef.TypeKind == TypeKind.Struct && !origDef.IsReadOnly)
        {
            reason = $"struct '{origDef.Name}' must be declared 'readonly'";
            return false;
        }
        if (origDef.TypeKind == TypeKind.Class && !origDef.IsRecord)
        {
            reason = $"non-record class '{origDef.Name}' is forbidden in pure domain";
            return false;
        }

        foreach (var arg in named.TypeArguments)
        {
            if (!ValidatePureType(arg, isPureDomainType, visiting, out reason))
            {
                return false;
            }
        }

        if (!visiting.Add(origDef))
        {
            reason = "";
            return true;
        }

        foreach (var member in origDef.GetMembers())
        {
            if (member is IFieldSymbol f && !f.IsStatic && !f.IsConst)
            {
                if (!f.IsReadOnly)
                {
                    reason = $"field '{origDef.Name}.{f.Name}' must be readonly";
                    return false;
                }
                if (!ValidatePureType(f.Type, isPureDomainType, visiting, out reason))
                {
                    return false;
                }
            }
            else if (member is IPropertySymbol p && !p.IsStatic)
            {
                if (origDef.IsRecord && p.IsImplicitlyDeclared && p.Name == "EqualityContract")
                {
                    continue;
                }
                if (p.SetMethod != null && !p.SetMethod.IsInitOnly)
                {
                    reason = $"property '{origDef.Name}.{p.Name}' must not have a mutable setter";
                    return false;
                }
                if (!ValidatePureType(p.Type, isPureDomainType, visiting, out reason))
                {
                    return false;
                }
            }
        }

        reason = "";
        return true;
    }

    public static bool IsAllowedBclMember(
        string metadataTypeName,
        string memberName,
        IReadOnlyList<Regex> extraAllowedCallPatterns,
        bool isIlAudit)
    {
        if (metadataTypeName.StartsWith("LambdaRay.PureFp.", StringComparison.Ordinal))
        {
            return true;
        }

        var normalizedMember = memberName.StartsWith("set_", StringComparison.Ordinal) ||
                               memberName.StartsWith("add_", StringComparison.Ordinal) ||
                               memberName.StartsWith("remove_", StringComparison.Ordinal)
            ? memberName
            : memberName;

        var candidateFull = $"{metadataTypeName}.{normalizedMember}";
        foreach (var re in extraAllowedCallPatterns)
        {
            if (re.IsMatch(candidateFull))
            {
                return true;
            }
        }

        if (metadataTypeName.StartsWith("System.Func`", StringComparison.Ordinal))
        {
            return normalizedMember is ".ctor" or "Invoke";
        }

        if (metadataTypeName == "System.Nullable`1")
        {
            return normalizedMember is ".ctor" or "get_HasValue" or "HasValue" or "get_Value" or "Value" or "GetValueOrDefault" or "Equals";
        }

        if (NumericPrimitiveTypes.Contains(metadataTypeName))
        {
            return AllowedNumericMembers.Contains(normalizedMember);
        }

        if (AllowedMembersByType.TryGetValue(metadataTypeName, out var allowedSet) &&
            allowedSet.Contains(normalizedMember))
        {
            return true;
        }

        if (isIlAudit && IsAllowedCompilerPlumbing(metadataTypeName, normalizedMember))
        {
            return true;
        }

        return false;
    }

    private static bool IsAllowedCompilerPlumbing(string metadataTypeName, string memberName)
    {
        return (metadataTypeName == "System.Object" && memberName == ".ctor")
            || (metadataTypeName == "System.ValueType" && memberName is "Equals" or "GetHashCode")
            || (metadataTypeName == "System.Type" && memberName == "op_Equality")
            || (metadataTypeName == "System.Collections.Generic.EqualityComparer`1" &&
                memberName is "get_Default" or "Equals" or "GetHashCode")
            || (metadataTypeName == "System.Runtime.CompilerServices.DefaultInterpolatedStringHandler" &&
                memberName is ".ctor" or "AppendLiteral" or "AppendFormatted" or "ToStringAndClear")
            || (metadataTypeName == "System.Runtime.CompilerServices.SwitchExpressionException" &&
                memberName == ".ctor")
            || (metadataTypeName == "System.Runtime.CompilerServices.RuntimeHelpers" &&
                memberName == "IsReferenceOrContainsReferences")
            || (metadataTypeName == "System.Diagnostics.DebuggerStepThroughAttribute" && memberName == ".ctor")
            || (metadataTypeName == "System.Runtime.CompilerServices.CompilerGeneratedAttribute" && memberName == ".ctor");
    }

    public static Regex CompileAllowPattern(string pattern)
    {
        if (pattern.StartsWith('/') && pattern.EndsWith('/') && pattern.Length > 2)
        {
            return new Regex(pattern[1..^1], RegexOptions.Compiled);
        }
        return new Regex($"^{Regex.Escape(pattern)}$", RegexOptions.Compiled);
    }
}
