using System;
using System.Collections.Generic;
using System.Collections.Immutable;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Reflection.Emit;
using System.Reflection.Metadata;
using System.Reflection.Metadata.Ecma335;
using System.Reflection.PortableExecutable;
using System.Text.RegularExpressions;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;

namespace LambdaRay.Observe;

internal static class PureFpIlAuditor
{
    internal sealed record SourceLoc(string File, int Line, int Col);

    private static readonly Dictionary<ushort, OpCode> OpcodeMap = BuildOpcodeMap();

    private static Dictionary<ushort, OpCode> BuildOpcodeMap()
    {
        var map = new Dictionary<ushort, OpCode>();
        foreach (var fi in typeof(OpCodes).GetFields(BindingFlags.Public | BindingFlags.Static))
        {
            if (fi.GetValue(null) is OpCode op)
            {
                map[(ushort)op.Value] = op;
            }
        }
        return map;
    }

    public static bool Audit(
        CSharpCompilation compilation,
        HashSet<string> pureDomainTypeClrNames,
        HashSet<(string TypeClrName, string MethodName)> pureDomainMethodKeys,
        bool auditWholePureTypes,
        Dictionary<(string TypeClrName, string MethodName), SourceLoc> methodLocations,
        IReadOnlyList<Regex> extraAllowedCallPatterns,
        List<PureFpVerifier.Violation> violations)
    {
        using var peStream = new MemoryStream();
        var emitResult = compilation.Emit(peStream);
        if (!emitResult.Success)
        {
            return false;
        }

        peStream.Position = 0;
        using var peReader = new PEReader(peStream);
        var reader = peReader.GetMetadataReader();
        var typeProvider = new ClrTypeNameProvider();

        foreach (var typeHandle in reader.TypeDefinitions)
        {
            var typeDef = reader.GetTypeDefinition(typeHandle);
            var typeClrName = GetTypeDefFullName(reader, typeHandle, typeDef);
            if (typeClrName == "<Module>" || typeClrName.StartsWith("LambdaRay.PureFp.", StringComparison.Ordinal))
            {
                continue;
            }

            var effectiveOwnerClr = StripCompilerNestedSuffix(typeClrName);
            var isPureType = pureDomainTypeClrNames.Contains(typeClrName) ||
                             (typeClrName != effectiveOwnerClr && pureDomainTypeClrNames.Contains(effectiveOwnerClr));

            var hasPureMethodInType = false;
            if (!isPureType)
            {
                foreach (var mh in typeDef.GetMethods())
                {
                    var md = reader.GetMethodDefinition(mh);
                    var mName = reader.GetString(md.Name);
                    if (pureDomainMethodKeys.Contains((typeClrName, mName)) ||
                        IsCompilerOwnedPureNestedMethod(typeClrName, mName, pureDomainMethodKeys))
                    {
                        hasPureMethodInType = true;
                        break;
                    }
                }
            }

            if (!isPureType && !hasPureMethodInType)
            {
                continue;
            }

            var fallbackLoc = FindTypeLocation(typeClrName, effectiveOwnerClr, methodLocations);

            if (isPureType && (typeDef.Attributes & TypeAttributes.LayoutMask) == TypeAttributes.ExplicitLayout)
            {
                violations.Add(new PureFpVerifier.Violation(
                    fallbackLoc.File, fallbackLoc.Line, fallbackLoc.Col,
                    "il-explicit-layout",
                    $"type '{typeClrName}' uses forbidden explicit layout in IL metadata"));
            }

            var isEnum = IsEnumType(reader, typeDef);
            var isClosureDisplay = IsCompilerGeneratedType(reader, typeDef);
            if (isPureType && !isEnum && !isClosureDisplay)
            {
                foreach (var fieldHandle in typeDef.GetFields())
                {
                    var fd = reader.GetFieldDefinition(fieldHandle);
                    var isInitOnly = (fd.Attributes & FieldAttributes.InitOnly) != 0;
                    var isLiteral = (fd.Attributes & FieldAttributes.Literal) != 0;
                    if (!isInitOnly && !isLiteral)
                    {
                        var fName = reader.GetString(fd.Name);
                        violations.Add(new PureFpVerifier.Violation(
                            fallbackLoc.File, fallbackLoc.Line, fallbackLoc.Col,
                            "il-mutable-field",
                            $"mutable field '{typeClrName}.{fName}' detected in IL metadata"));
                    }
                }
            }

            var isRecordType = HasPrintMembers(reader, typeDef);
            foreach (var methodHandle in typeDef.GetMethods())
            {
                var md = reader.GetMethodDefinition(methodHandle);
                var methodName = reader.GetString(md.Name);

                var shouldAuditMethod = isPureType ||
                                        pureDomainMethodKeys.Contains((typeClrName, methodName)) ||
                                        IsCompilerOwnedPureNestedMethod(typeClrName, methodName, pureDomainMethodKeys);
                if (!shouldAuditMethod && auditWholePureTypes && pureDomainTypeClrNames.Contains(typeClrName))
                {
                    shouldAuditMethod = true;
                }
                if (!shouldAuditMethod)
                {
                    continue;
                }

                if (isRecordType && IsSynthesizedRecordPlumbing(reader, md, methodName))
                {
                    continue;
                }

                if (md.RelativeVirtualAddress == 0)
                {
                    continue;
                }

                var loc = ResolveMethodLocation(typeClrName, effectiveOwnerClr, methodName, methodLocations) ?? fallbackLoc;
                AuditMethodBody(
                    peReader, reader, typeProvider, md, typeClrName, methodName, loc,
                    pureDomainTypeClrNames, pureDomainMethodKeys, extraAllowedCallPatterns, violations);
            }
        }

        return true;
    }

    private static void AuditMethodBody(
        PEReader peReader,
        MetadataReader reader,
        ClrTypeNameProvider typeProvider,
        MethodDefinition md,
        string ownerClrName,
        string methodName,
        SourceLoc loc,
        HashSet<string> pureDomainTypeClrNames,
        HashSet<(string TypeClrName, string MethodName)> pureDomainMethodKeys,
        IReadOnlyList<Regex> extraAllowedCallPatterns,
        List<PureFpVerifier.Violation> violations)
    {
        var body = peReader.GetMethodBody(md.RelativeVirtualAddress);
        var il = body.GetILReader();
        var isCtor = methodName == ".ctor";
        var isCctor = methodName == ".cctor";
        var isInitSetter = methodName.StartsWith("set_", StringComparison.Ordinal) &&
                           IsInitOnlySetter(reader, md);

        while (il.RemainingBytes > 0)
        {
            byte first = il.ReadByte();
            ushort code = first == 0xFE && il.RemainingBytes > 0
                ? (ushort)(0xFE00 | il.ReadByte())
                : first;

            if (!OpcodeMap.TryGetValue(code, out var opCode))
            {
                break;
            }

            int token = 0;
            bool hasToken = false;
            switch (opCode.OperandType)
            {
                case OperandType.InlineNone:
                    break;
                case OperandType.ShortInlineBrTarget:
                case OperandType.ShortInlineI:
                case OperandType.ShortInlineVar:
                    il.ReadByte();
                    break;
                case OperandType.InlineVar:
                    il.ReadUInt16();
                    break;
                case OperandType.InlineI:
                case OperandType.ShortInlineR:
                case OperandType.InlineBrTarget:
                    il.ReadInt32();
                    break;
                case OperandType.InlineI8:
                case OperandType.InlineR:
                    il.ReadInt64();
                    break;
                case OperandType.InlineMethod:
                case OperandType.InlineField:
                case OperandType.InlineType:
                case OperandType.InlineSig:
                case OperandType.InlineTok:
                case OperandType.InlineString:
                    token = il.ReadInt32();
                    hasToken = true;
                    break;
                case OperandType.InlineSwitch:
                    uint count = il.ReadUInt32();
                    for (uint i = 0; i < count; i++)
                    {
                        il.ReadInt32();
                    }
                    break;
            }

            if (IsHardForbiddenOpcode(opCode))
            {
                violations.Add(new PureFpVerifier.Violation(
                    loc.File, loc.Line, loc.Col,
                    "il-disallowed-opcode",
                    $"forbidden IL instruction '{opCode.Name}' in '{ownerClrName}.{methodName}'"));
                continue;
            }

            if (!hasToken)
            {
                continue;
            }

            if (opCode == OpCodes.Stfld)
            {
                var (fType, fName, _) = ResolveFieldTarget(reader, typeProvider, token);
                var isClosureDisplayField = fType.Contains("+<>c__DisplayClass", StringComparison.Ordinal);
                if (!isClosureDisplayField)
                {
                    if (!isCtor && !isInitSetter)
                    {
                        violations.Add(new PureFpVerifier.Violation(
                            loc.File, loc.Line, loc.Col,
                            "il-disallowed-opcode",
                            $"forbidden instance field store 'stfld' outside constructor/init in '{ownerClrName}.{methodName}'"));
                    }
                    else if (!string.IsNullOrEmpty(fType) && fType != ownerClrName)
                    {
                        violations.Add(new PureFpVerifier.Violation(
                            loc.File, loc.Line, loc.Col,
                            "il-disallowed-opcode",
                            $"forbidden 'stfld' to foreign field '{fType}.{fName}' in '{ownerClrName}.{methodName}'"));
                    }
                }
                continue;
            }

            if (opCode == OpCodes.Stsfld)
            {
                var (fType, fName, isInitOnlyField) = ResolveFieldTarget(reader, typeProvider, token);
                var isLambdaCache = fType.EndsWith("+<>c", StringComparison.Ordinal) && fName.StartsWith("<>9", StringComparison.Ordinal);
                if (!isLambdaCache && !(isCctor && isInitOnlyField && fType == ownerClrName))
                {
                    violations.Add(new PureFpVerifier.Violation(
                        loc.File, loc.Line, loc.Col,
                        "il-disallowed-opcode",
                        $"forbidden static field store 'stsfld' to '{fType}.{fName}' in '{ownerClrName}.{methodName}'"));
                }
                continue;
            }

            if (opCode == OpCodes.Ldsfld || opCode == OpCodes.Ldsflda)
            {
                var (fType, fName, isInitOnlyField) = ResolveFieldTarget(reader, typeProvider, token);
                if (opCode == OpCodes.Ldsflda && !isInitOnlyField)
                {
                    violations.Add(new PureFpVerifier.Violation(
                        loc.File, loc.Line, loc.Col,
                        "il-disallowed-opcode",
                        $"address of static field '{fType}.{fName}' in '{ownerClrName}.{methodName}'"));
                    continue;
                }
                if (!IsAllowedTarget(fType, fName, pureDomainTypeClrNames, pureDomainMethodKeys, extraAllowedCallPatterns))
                {
                    violations.Add(new PureFpVerifier.Violation(
                        loc.File, loc.Line, loc.Col,
                        "il-disallowed-call",
                        $"disallowed static field access '{fType}.{fName}' in '{ownerClrName}.{methodName}'"));
                }
                continue;
            }

            if (opCode == OpCodes.Call || opCode == OpCodes.Callvirt || opCode == OpCodes.Newobj ||
                opCode == OpCodes.Ldftn || opCode == OpCodes.Ldvirtftn)
            {
                var (tType, tName) = ResolveMethodTarget(reader, typeProvider, token);
                if (!string.IsNullOrEmpty(tType) &&
                    !IsAllowedTarget(tType, tName, pureDomainTypeClrNames, pureDomainMethodKeys, extraAllowedCallPatterns))
                {
                    violations.Add(new PureFpVerifier.Violation(
                        loc.File, loc.Line, loc.Col,
                        "il-disallowed-call",
                        $"disallowed IL target '{tType}.{tName}' in '{ownerClrName}.{methodName}'"));
                }
            }
        }
    }

    private static bool IsHardForbiddenOpcode(OpCode op)
    {
        var name = op.Name ?? "";
        return name.StartsWith("stelem", StringComparison.Ordinal)
            || name.StartsWith("stind", StringComparison.Ordinal)
            || name is "cpblk" or "initblk" or "localloc" or "mkrefany" or "refanyval" or "jmp" or "calli";
    }

    private static bool IsAllowedTarget(
        string targetTypeClrName,
        string memberName,
        HashSet<string> pureDomainTypeClrNames,
        HashSet<(string TypeClrName, string MethodName)> pureDomainMethodKeys,
        IReadOnlyList<Regex> extraAllowedCallPatterns)
    {
        if (string.IsNullOrEmpty(targetTypeClrName)) return false;

        var strippedTarget = StripCompilerNestedSuffix(targetTypeClrName);
        if (pureDomainTypeClrNames.Contains(targetTypeClrName) ||
            pureDomainTypeClrNames.Contains(strippedTarget) ||
            pureDomainMethodKeys.Contains((targetTypeClrName, memberName)))
        {
            return true;
        }

        if (targetTypeClrName.StartsWith("LambdaRay.PureFp.", StringComparison.Ordinal))
        {
            return true;
        }

        if (targetTypeClrName == "<PrivateImplementationDetails>" &&
            memberName.StartsWith("ThrowSwitchExpressionException", StringComparison.Ordinal))
        {
            return true;
        }

        var normalized = targetTypeClrName.Replace('+', '.');
        return PureFpTaming.IsAllowedBclMember(normalized, memberName, extraAllowedCallPatterns, isIlAudit: true);
    }

    private static (string TypeClr, string MemberName, bool IsInitOnly) ResolveFieldTarget(
        MetadataReader reader,
        ClrTypeNameProvider typeProvider,
        int token)
    {
        var handle = MetadataTokens.EntityHandle(token);
        if (handle.Kind == HandleKind.FieldDefinition)
        {
            var fd = reader.GetFieldDefinition((FieldDefinitionHandle)handle);
            var decl = fd.GetDeclaringType();
            var tName = decl.IsNil ? "" : GetTypeDefFullName(reader, decl, reader.GetTypeDefinition(decl));
            return (tName, reader.GetString(fd.Name), (fd.Attributes & FieldAttributes.InitOnly) != 0);
        }
        if (handle.Kind == HandleKind.MemberReference)
        {
            var mr = reader.GetMemberReference((MemberReferenceHandle)handle);
            var tName = ResolveMemberRefParentType(reader, typeProvider, mr.Parent);
            return (tName, reader.GetString(mr.Name), false);
        }
        return ("", "", false);
    }

    private static (string TypeClr, string MemberName) ResolveMethodTarget(
        MetadataReader reader,
        ClrTypeNameProvider typeProvider,
        int token)
    {
        var handle = MetadataTokens.EntityHandle(token);
        if (handle.Kind == HandleKind.MethodSpecification)
        {
            var ms = reader.GetMethodSpecification((MethodSpecificationHandle)handle);
            handle = ms.Method;
        }
        if (handle.Kind == HandleKind.MethodDefinition)
        {
            var md = reader.GetMethodDefinition((MethodDefinitionHandle)handle);
            var decl = md.GetDeclaringType();
            var tName = decl.IsNil ? "" : GetTypeDefFullName(reader, decl, reader.GetTypeDefinition(decl));
            return (tName, reader.GetString(md.Name));
        }
        if (handle.Kind == HandleKind.MemberReference)
        {
            var mr = reader.GetMemberReference((MemberReferenceHandle)handle);
            var tName = ResolveMemberRefParentType(reader, typeProvider, mr.Parent);
            return (tName, reader.GetString(mr.Name));
        }
        return ("", "");
    }

    private static string ResolveMemberRefParentType(
        MetadataReader reader,
        ClrTypeNameProvider typeProvider,
        EntityHandle parent)
    {
        return parent.Kind switch
        {
            HandleKind.TypeReference => GetTypeRefFullName(reader, (TypeReferenceHandle)parent),
            HandleKind.TypeDefinition => GetTypeDefFullName(reader, (TypeDefinitionHandle)parent, reader.GetTypeDefinition((TypeDefinitionHandle)parent)),
            HandleKind.TypeSpecification => reader.GetTypeSpecification((TypeSpecificationHandle)parent).DecodeSignature(typeProvider, null),
            _ => "",
        };
    }

    private static string GetTypeDefFullName(MetadataReader reader, TypeDefinitionHandle handle, TypeDefinition td)
    {
        var name = reader.GetString(td.Name);
        if (td.IsNested)
        {
            var encHandle = td.GetDeclaringType();
            var enc = GetTypeDefFullName(reader, encHandle, reader.GetTypeDefinition(encHandle));
            return $"{enc}+{name}";
        }
        var ns = reader.GetString(td.Namespace);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    private static string GetTypeRefFullName(MetadataReader reader, TypeReferenceHandle handle)
    {
        var tr = reader.GetTypeReference(handle);
        var name = reader.GetString(tr.Name);
        if (tr.ResolutionScope.Kind == HandleKind.TypeReference)
        {
            var enc = GetTypeRefFullName(reader, (TypeReferenceHandle)tr.ResolutionScope);
            return $"{enc}+{name}";
        }
        var ns = reader.GetString(tr.Namespace);
        return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
    }

    private static string StripCompilerNestedSuffix(string clrName)
    {
        var idx = clrName.IndexOf("+<>c", StringComparison.Ordinal);
        return idx >= 0 ? clrName[..idx] : clrName;
    }

    private static bool IsCompilerGeneratedType(MetadataReader reader, TypeDefinition td)
    {
        var name = reader.GetString(td.Name);
        return name.StartsWith("<>", StringComparison.Ordinal) || HasCompilerGeneratedAttribute(reader, td.GetCustomAttributes());
    }

    private static bool IsEnumType(MetadataReader reader, TypeDefinition td)
    {
        if (td.BaseType.IsNil) return false;
        var baseName = td.BaseType.Kind == HandleKind.TypeReference
            ? GetTypeRefFullName(reader, (TypeReferenceHandle)td.BaseType)
            : "";
        return baseName == "System.Enum";
    }

    private static bool HasPrintMembers(MetadataReader reader, TypeDefinition td)
    {
        foreach (var mh in td.GetMethods())
        {
            var md = reader.GetMethodDefinition(mh);
            if (reader.GetString(md.Name) == "PrintMembers")
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsSynthesizedRecordPlumbing(MetadataReader reader, MethodDefinition md, string name)
    {
        if (name is not ("PrintMembers" or "ToString" or "Equals" or "GetHashCode" or "<Clone>$" or "Deconstruct" or "op_Equality" or "op_Inequality" or "get_EqualityContract"))
        {
            return false;
        }
        return HasCompilerGeneratedAttribute(reader, md.GetCustomAttributes());
    }

    private static bool HasCompilerGeneratedAttribute(MetadataReader reader, CustomAttributeHandleCollection attrs)
    {
        foreach (var ah in attrs)
        {
            var ca = reader.GetCustomAttribute(ah);
            if (ca.Constructor.Kind == HandleKind.MemberReference)
            {
                var mr = reader.GetMemberReference((MemberReferenceHandle)ca.Constructor);
                if (mr.Parent.Kind == HandleKind.TypeReference)
                {
                    var trName = GetTypeRefFullName(reader, (TypeReferenceHandle)mr.Parent);
                    if (trName == "System.Runtime.CompilerServices.CompilerGeneratedAttribute")
                    {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    private static bool IsInitOnlySetter(MetadataReader reader, MethodDefinition md)
    {
        try
        {
            var sig = md.DecodeSignature(new ReturnModReqProvider(), null);
            return sig.ReturnType.Contains("IsExternalInit", StringComparison.Ordinal);
        }
        catch
        {
            return false;
        }
    }

    private static bool IsCompilerOwnedPureNestedMethod(
        string typeClrName,
        string methodName,
        HashSet<(string TypeClrName, string MethodName)> pureDomainMethodKeys)
    {
        var outer = StripCompilerNestedSuffix(typeClrName);
        if (methodName.StartsWith("<", StringComparison.Ordinal))
        {
            var closeIdx = methodName.IndexOf('>');
            if (closeIdx > 1)
            {
                var ownerMethod = methodName[1..closeIdx];
                return pureDomainMethodKeys.Contains((outer, ownerMethod));
            }
        }
        return false;
    }

    private static SourceLoc FindTypeLocation(
        string typeClrName,
        string strippedClr,
        Dictionary<(string TypeClrName, string MethodName), SourceLoc> locs)
    {
        foreach (var kv in locs)
        {
            if (kv.Key.TypeClrName == typeClrName || kv.Key.TypeClrName == strippedClr)
            {
                return kv.Value;
            }
        }
        return new SourceLoc("<unknown>", 1, 1);
    }

    private static SourceLoc? ResolveMethodLocation(
        string typeClrName,
        string strippedClr,
        string methodName,
        Dictionary<(string TypeClrName, string MethodName), SourceLoc> locs)
    {
        if (locs.TryGetValue((typeClrName, methodName), out var exact))
        {
            return exact;
        }
        if (methodName.StartsWith("<", StringComparison.Ordinal))
        {
            var closeIdx = methodName.IndexOf('>');
            if (closeIdx > 1)
            {
                var outerMethod = methodName[1..closeIdx];
                if (locs.TryGetValue((strippedClr, outerMethod), out var outerLoc))
                {
                    return outerLoc;
                }
            }
        }
        return null;
    }

    private sealed class ClrTypeNameProvider : ISignatureTypeProvider<string, object?>
    {
        public string GetPrimitiveType(PrimitiveTypeCode typeCode) => typeCode switch
        {
            PrimitiveTypeCode.Boolean => "System.Boolean",
            PrimitiveTypeCode.Byte => "System.Byte",
            PrimitiveTypeCode.SByte => "System.SByte",
            PrimitiveTypeCode.Int16 => "System.Int16",
            PrimitiveTypeCode.UInt16 => "System.UInt16",
            PrimitiveTypeCode.Int32 => "System.Int32",
            PrimitiveTypeCode.UInt32 => "System.UInt32",
            PrimitiveTypeCode.Int64 => "System.Int64",
            PrimitiveTypeCode.UInt64 => "System.UInt64",
            PrimitiveTypeCode.IntPtr => "System.IntPtr",
            PrimitiveTypeCode.UIntPtr => "System.UIntPtr",
            PrimitiveTypeCode.Single => "System.Single",
            PrimitiveTypeCode.Double => "System.Double",
            PrimitiveTypeCode.Char => "System.Char",
            PrimitiveTypeCode.String => "System.String",
            PrimitiveTypeCode.Object => "System.Object",
            PrimitiveTypeCode.Void => "System.Void",
            PrimitiveTypeCode.TypedReference => "System.TypedReference",
            _ => "System.Object",
        };

        public string GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte rawTypeKind) =>
            GetTypeDefFullName(reader, handle, reader.GetTypeDefinition(handle));

        public string GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte rawTypeKind) =>
            GetTypeRefFullName(reader, handle);

        public string GetTypeFromSpecification(MetadataReader reader, object? genericContext, TypeSpecificationHandle handle, byte rawTypeKind) =>
            reader.GetTypeSpecification(handle).DecodeSignature(this, genericContext);

        public string GetGenericInstantiation(string genericType, ImmutableArray<string> typeArguments) => genericType;
        public string GetSZArrayType(string elementType) => $"{elementType}[]";
        public string GetArrayType(string elementType, ArrayShape shape) => $"{elementType}[]";
        public string GetByReferenceType(string elementType) => $"{elementType}&";
        public string GetPointerType(string elementType) => $"{elementType}*";
        public string GetPinnedType(string elementType) => elementType;
        public string GetGenericMethodParameter(object? genericContext, int index) => $"!!{index}";
        public string GetGenericTypeParameter(object? genericContext, int index) => $"!{index}";
        public string GetModifiedType(string modifier, string unmodifiedType, bool isRequired) => unmodifiedType;
        public string GetFunctionPointerType(MethodSignature<string> signature) => "fnptr";
    }

    private sealed class ReturnModReqProvider : ISignatureTypeProvider<string, object?>
    {
        public string GetPrimitiveType(PrimitiveTypeCode typeCode) => typeCode.ToString();
        public string GetTypeFromDefinition(MetadataReader reader, TypeDefinitionHandle handle, byte rawTypeKind) =>
            GetTypeDefFullName(reader, handle, reader.GetTypeDefinition(handle));
        public string GetTypeFromReference(MetadataReader reader, TypeReferenceHandle handle, byte rawTypeKind) =>
            GetTypeRefFullName(reader, handle);
        public string GetTypeFromSpecification(MetadataReader reader, object? genericContext, TypeSpecificationHandle handle, byte rawTypeKind) => "";
        public string GetGenericInstantiation(string genericType, ImmutableArray<string> typeArguments) => genericType;
        public string GetSZArrayType(string elementType) => elementType;
        public string GetArrayType(string elementType, ArrayShape shape) => elementType;
        public string GetByReferenceType(string elementType) => elementType;
        public string GetPointerType(string elementType) => elementType;
        public string GetPinnedType(string elementType) => elementType;
        public string GetGenericMethodParameter(object? genericContext, int index) => "";
        public string GetGenericTypeParameter(object? genericContext, int index) => "";
        public string GetModifiedType(string modifier, string unmodifiedType, bool isRequired) =>
            isRequired ? $"{modifier}|{unmodifiedType}" : unmodifiedType;
        public string GetFunctionPointerType(MethodSignature<string> signature) => "";
    }
}
